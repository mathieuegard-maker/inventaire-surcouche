// src/server/services/voice-ai.service.ts
// Service Dictée vocale IA 100 % Serveur :
// - Étape 1 : transcription audio directe via Gemini (streaming SSE, zéro stockage audio disque/DB, 1 crédit IA par session)
// - Étape 2 : analyse du texte corrigé en intentions structurées -> résolution séries (Catalogue Central + Graphe Wikidata/BnF)
//             et livres isolés (moteur PhotoAiService/BnF) — zéro ISBN halluciné par l'IA
// - Étape 3 : arbitrage persisté (pastilles de tomes, manquants simplement décochés) -> validation lot asynchrone (`voice_commit`).

import crypto from 'node:crypto';
import {
  cleanTitle,
  extractFranchiseBaseName,
  normalizeSeriesNumber,
  normalizeTextKey,
  tokenOverlapRatio
} from '../../shared/bibliographic/text-normalize.util';
import type {
  BackgroundJobView,
  BookMainCategory,
  OwnershipStatus,
  VoiceBookCandidateOption,
  VoiceExtractedEntry,
  VoiceIntentMediaHint,
  VoiceJobResultPayload,
  VoiceResolvedBookItem,
  VoiceResolvedItem,
  VoiceResolvedSeriesItem,
  VoiceSeriesOption,
  VoiceSeriesRangeIntent,
  VoiceSeriesVolumeOption,
  VoiceSingleBookIntent
} from '../../shared/types/domain.types';
import type { ServerConfig } from '../config';
import type { BibliographicConnectors, GraphSeriesWork } from '../connectors/types';
import type { GeminiConnector } from '../connectors/gemini.connector';
import { AppError } from '../middleware/error.middleware';
import type { BookRow, CatalogRepository, SeriesRow } from '../repositories/catalog.repo';
import type { BackgroundJobRow, JobRepository } from '../repositories/job.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { UserRepository } from '../repositories/user.repo';
import { mapJobRowToView, type JobHandlerContext } from '../workers/background-worker';
import { BookIdentifierService } from './acquisition/book-identifier.service';
import type { IngestionService } from './acquisition/ingestion.service';
import type { LibraryService } from './library.service';
import type { PhotoAiService } from './photo-ai.service';

const VOICE_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_TRANSCRIBE_SEGMENTS_PER_SESSION = 4;
const MAX_ANALYZE_CALLS_PER_SESSION = 3;
const MAX_FALLBACK_VOLUME_PROBES = 12;

interface VoiceSessionState {
  token: string;
  userId: string;
  libraryId: string;
  transcribeCount: number;
  analyzeCount: number;
  createdAt: number;
  expiresAt: number;
}

function currentMonthKey(): string {
  return new Date().toISOString().slice(0, 7);
}

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function mapMediaHintToFamily(hint?: VoiceIntentMediaHint): 'graphic' | 'prose' | 'neutral' {
  if (!hint || hint === 'Autre') return 'neutral';
  if (hint === 'BD' || hint === 'Manga' || hint === 'Comics') return 'graphic';
  if (hint === 'Roman' || hint === 'Jeunesse' || hint === 'Essai') return 'prose';
  return 'neutral';
}

function classifyCategoryFamily(cat?: BookMainCategory): 'graphic' | 'prose' | 'neutral' {
  if (!cat || cat === 'Autre') return 'neutral';
  if (cat === 'BD' || cat === 'Manga' || cat === 'Comics') return 'graphic';
  if (cat === 'Roman' || cat === 'Jeunesse' || cat === 'Essai' || cat === 'Poésie / Théâtre') return 'prose';
  return 'neutral';
}

function inferSeriesBooksMediaFamily(books: BookRow[]): 'graphic' | 'prose' | 'neutral' {
  let graphic = 0;
  let prose = 0;
  for (const b of books) {
    const fam = classifyCategoryFamily(b.main_category);
    if (fam === 'graphic') graphic++;
    else if (fam === 'prose') prose++;
  }
  if (graphic > prose) return 'graphic';
  if (prose > graphic) return 'prose';
  return 'neutral';
}

function normalizeVolumeKey(raw: string | number | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const norm = normalizeSeriesNumber(String(raw));
  if (norm) return norm;
  return String(raw).trim().toLowerCase();
}

function sortVolumes(volumes: VoiceSeriesVolumeOption[]): VoiceSeriesVolumeOption[] {
  return [...volumes].sort((a, b) => {
    if (Boolean(a.isHorsSerie) !== Boolean(b.isHorsSerie)) return a.isHorsSerie ? 1 : -1;
    const na = a.volumeNumber ?? 999_999;
    const nb = b.volumeNumber ?? 999_999;
    if (na !== nb) return na - nb;
    return a.volumeLabel.localeCompare(b.volumeLabel, 'fr', { numeric: true });
  });
}

/**
 * Calcule les pastilles initialement cochées pour une option de série donnée selon l'intention vocale.
 * Les tomes manquants (`all_except`) sont simplement exclus (décochés).
 */
export function computeSelectedVolumesForOption(
  option: VoiceSeriesOption,
  intent: VoiceSeriesRangeIntent
): string[] {
  const excludedKeys = new Set((intent.excludedVolumes ?? []).map(normalizeVolumeKey).filter(Boolean));
  const includedKeys = new Set((intent.includedVolumes ?? []).map(normalizeVolumeKey).filter(Boolean));
  const excludedHints = (intent.excludedTitleHints ?? [])
    .map((h) => ({
      volKey: h.volume ? normalizeVolumeKey(h.volume) : '',
      normTitle: normalizeTextKey(cleanTitle(h.title))
    }))
    .filter((h) => Boolean(h.volKey || h.normTitle));

  const matchesExcluded = (v: VoiceSeriesVolumeOption): boolean => {
    const vKey = normalizeVolumeKey(v.volumeNumber ?? v.volumeLabel);
    if (vKey && excludedKeys.has(vKey)) return true;
    if (excludedHints.length === 0) return false;
    const normTitle = normalizeTextKey(cleanTitle(v.title));
    for (const h of excludedHints) {
      if (h.volKey && vKey && h.volKey === vKey) return true;
      if (h.normTitle && normTitle && (normTitle === h.normTitle || tokenOverlapRatio(h.normTitle, normTitle) >= 0.6)) {
        return true;
      }
    }
    return false;
  };

  if (intent.selectionMode === 'include_list') {
    const selected: string[] = [];
    for (const v of option.volumes) {
      const vKey = normalizeVolumeKey(v.volumeNumber ?? v.volumeLabel);
      if (vKey && includedKeys.has(vKey) && !matchesExcluded(v)) {
        selected.push(v.volumeLabel);
      }
    }
    return selected;
  }

  // `all` ou `all_except` : sélectionne les tomes unitaires (hors hors-série) sauf les manquants
  const selected: string[] = [];
  for (const v of option.volumes) {
    if (v.isHorsSerie) continue;
    if (intent.selectionMode === 'all_except' && matchesExcluded(v)) continue;
    selected.push(v.volumeLabel);
  }
  return selected;
}

export class VoiceAiService {
  private readonly config: ServerConfig;
  private readonly gemini: GeminiConnector;
  private readonly connectors: BibliographicConnectors;
  private readonly userRepo: UserRepository;
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly jobRepo: JobRepository;
  private readonly ingestionService: IngestionService;
  private readonly libraryService: LibraryService;
  private readonly photoAiService: PhotoAiService;
  private readonly bookIdentifier: BookIdentifierService;
  private readonly onJobChanged?: (job: BackgroundJobRow) => void;
  private readonly sessions = new Map<string, VoiceSessionState>();

  constructor(deps: {
    config: ServerConfig;
    gemini: GeminiConnector;
    connectors: BibliographicConnectors;
    userRepo: UserRepository;
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    jobRepo: JobRepository;
    ingestionService: IngestionService;
    libraryService: LibraryService;
    photoAiService: PhotoAiService;
    bookIdentifier?: BookIdentifierService;
    onJobChanged?: (job: BackgroundJobRow) => void;
  }) {
    this.config = deps.config;
    this.gemini = deps.gemini;
    this.connectors = deps.connectors;
    this.userRepo = deps.userRepo;
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.jobRepo = deps.jobRepo;
    this.ingestionService = deps.ingestionService;
    this.libraryService = deps.libraryService;
    this.photoAiService = deps.photoAiService;
    this.bookIdentifier = deps.bookIdentifier ?? new BookIdentifierService({ connectors: deps.connectors });
    this.onJobChanged = deps.onJobChanged;
  }

  private pruneExpiredSessions(nowMs = Date.now()): void {
    for (const [token, sess] of this.sessions.entries()) {
      if (sess.expiresAt <= nowMs) {
        this.sessions.delete(token);
      }
    }
    if (this.sessions.size > 500) {
      const oldest = Array.from(this.sessions.entries()).sort((a, b) => a[1].createdAt - b[1].createdAt);
      for (const [token] of oldest.slice(0, 100)) {
        this.sessions.delete(token);
      }
    }
  }

  private getValidSession(
    token: string | undefined,
    userId: string,
    libraryId: string
  ): VoiceSessionState | null {
    if (!token) return null;
    this.pruneExpiredSessions();
    const sess = this.sessions.get(token);
    if (!sess) return null;
    if (sess.userId !== userId || sess.libraryId !== libraryId) return null;
    if (sess.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    return sess;
  }

  private assertOwnedJob(jobId: string, libraryId: string): BackgroundJobRow {
    const row = this.jobRepo.findJobById(jobId);
    if (!row || row.type !== 'voice_ai') {
      throw new AppError(404, 'VOICE_JOB_NOT_FOUND', 'Session de dictée vocale introuvable.');
    }
    if (row.library_id !== libraryId) {
      throw new AppError(403, 'FORBIDDEN', 'Accès refusé à cette session de dictée vocale.');
    }
    return row;
  }

  private parseResult(row: BackgroundJobRow): VoiceJobResultPayload {
    if (row.result_json) {
      try {
        const parsed = JSON.parse(row.result_json) as Partial<VoiceJobResultPayload>;
        return {
          transcript: typeof parsed.transcript === 'string' ? parsed.transcript : '',
          items: Array.isArray(parsed.items) ? parsed.items : [],
          committedAt: parsed.committedAt ?? null,
          committedCount: typeof parsed.committedCount === 'number' ? parsed.committedCount : undefined,
          unresolvedLabels: Array.isArray(parsed.unresolvedLabels) ? parsed.unresolvedLabels : undefined
        };
      } catch {
        // fallback below
      }
    }
    return { transcript: '', items: [], committedAt: null };
  }

  private currentQuotaSnapshot(userId: string): { monthKey: string; used: number; limit: number; remaining: number } {
    const monthKey = currentMonthKey();
    const limit = this.config.monthlyAiQuota;
    const usage = this.userRepo.getAiUsage(userId);
    const used = usage && usage.month_key === monthKey ? usage.month_used : 0;
    return {
      monthKey,
      used,
      limit,
      remaining: Math.max(0, limit - used)
    };
  }

  // ==================== ÉTAPE 1 : TRANSCRIPTION AUDIO (STREAMING) ====================

  async transcribeAudio(input: {
    userId: string;
    libraryId: string;
    isAdmin: boolean;
    audioDataUrl: string;
    mimeType: string;
    sessionToken?: string;
    onChunk?: (chunkText: string) => void;
  }): Promise<{
    transcript: string;
    sessionToken: string;
    quota: { monthKey: string; used: number; limit: number; remaining: number };
  }> {
    if (!this.gemini.isConfigured() || !this.gemini.transcribeVoiceAudio) {
      throw new AppError(503, 'GEMINI_NOT_CONFIGURED', 'Le service de dictée vocale IA n’est pas configuré sur le serveur.');
    }

    const monthKey = currentMonthKey();
    const limit = this.config.monthlyAiQuota;
    const nowIso = new Date().toISOString();

    let existingSession = this.getValidSession(input.sessionToken, input.userId, input.libraryId);
    let consumedCredit = false;
    let updatedQuota = this.currentQuotaSnapshot(input.userId);

    if (existingSession && existingSession.transcribeCount < MAX_TRANSCRIBE_SEGMENTS_PER_SESSION) {
      // Suite vocale rattachée à une session active : incluse dans le même crédit IA
      existingSession.transcribeCount += 1;
      existingSession.expiresAt = Date.now() + VOICE_SESSION_TTL_MS;
    } else {
      const reservation = this.userRepo.consumeAiUsageIfAvailable(
        input.userId,
        monthKey,
        limit,
        input.isAdmin,
        nowIso
      );
      if (!reservation.allowed) {
        throw new AppError(429, 'AI_QUOTA_EXCEEDED', `Quota mensuel IA atteint (${limit}/${limit}).`);
      }
      consumedCredit = true;
      updatedQuota = {
        monthKey,
        used: reservation.usage.month_used,
        limit,
        remaining: Math.max(0, limit - reservation.usage.month_used)
      };
      existingSession = {
        token: generateId('vsess'),
        userId: input.userId,
        libraryId: input.libraryId,
        transcribeCount: 1,
        analyzeCount: 0,
        createdAt: Date.now(),
        expiresAt: Date.now() + VOICE_SESSION_TTL_MS
      };
      this.sessions.set(existingSession.token, existingSession);
    }

    try {
      const transcript = await this.gemini.transcribeVoiceAudio({
        audioDataUrl: input.audioDataUrl,
        mimeType: input.mimeType,
        onChunk: input.onChunk
      });
      return {
        transcript: transcript.trim(),
        sessionToken: existingSession.token,
        quota: updatedQuota
      };
    } catch (err) {
      if (consumedCredit) {
        this.userRepo.refundAiUsage(input.userId, monthKey, new Date().toISOString());
        this.sessions.delete(existingSession.token);
      } else if (existingSession) {
        existingSession.transcribeCount = Math.max(0, existingSession.transcribeCount - 1);
      }
      const msg = err instanceof Error ? err.message : 'Erreur lors de la transcription vocale.';
      throw new AppError(502, 'VOICE_TRANSCRIBE_FAILED', msg);
    }
  }

  // ==================== ÉTAPE 2 : ANALYSE TEXTE -> JOB SERVEUR ====================

  createAnalyzeJob(input: {
    userId: string;
    libraryId: string;
    isAdmin: boolean;
    transcript: string;
    sessionToken?: string;
  }): {
    job: BackgroundJobView;
    sessionToken: string;
    quota: { monthKey: string; used: number; limit: number; remaining: number };
  } {
    if (!this.gemini.isConfigured() || !this.gemini.extractVoiceIntentsFromText) {
      throw new AppError(503, 'GEMINI_NOT_CONFIGURED', 'Le service d’analyse vocale IA n’est pas configuré sur le serveur.');
    }

    const cleanTranscript = input.transcript.trim();
    if (cleanTranscript.length < 2) {
      throw new AppError(400, 'EMPTY_TRANSCRIPT', 'Le texte à analyser est vide.');
    }

    const monthKey = currentMonthKey();
    const limit = this.config.monthlyAiQuota;
    const now = new Date().toISOString();

    let session = this.getValidSession(input.sessionToken, input.userId, input.libraryId);
    let quota = this.currentQuotaSnapshot(input.userId);
    let consumedNewCredit = false;

    if (session && session.analyzeCount < MAX_ANALYZE_CALLS_PER_SESSION) {
      session.analyzeCount += 1;
      session.expiresAt = Date.now() + VOICE_SESSION_TTL_MS;
    } else {
      const reservation = this.userRepo.consumeAiUsageIfAvailable(
        input.userId,
        monthKey,
        limit,
        input.isAdmin,
        now
      );
      if (!reservation.allowed) {
        throw new AppError(429, 'AI_QUOTA_EXCEEDED', `Quota mensuel IA atteint (${limit}/${limit}).`);
      }
      consumedNewCredit = true;
      quota = {
        monthKey,
        used: reservation.usage.month_used,
        limit,
        remaining: Math.max(0, limit - reservation.usage.month_used)
      };
      session = {
        token: generateId('vsess'),
        userId: input.userId,
        libraryId: input.libraryId,
        transcribeCount: 0,
        analyzeCount: 1,
        createdAt: Date.now(),
        expiresAt: Date.now() + VOICE_SESSION_TTL_MS
      };
      this.sessions.set(session.token, session);
    }

    const row = this.jobRepo.createJob({
      id: generateId('vjob'),
      type: 'voice_ai',
      userId: input.userId,
      libraryId: input.libraryId,
      payload: {
        transcript: cleanTranscript,
        sessionToken: session.token,
        consumedNewCredit
      },
      progressTotal: 1,
      now
    });

    this.onJobChanged?.(row);

    return {
      job: mapJobRowToView(row),
      sessionToken: session.token,
      quota
    };
  }

  private lookupHouseholdStatus(libraryId: string, bookId?: string | null, isbn13?: string | null): OwnershipStatus {
    if (bookId) {
      const lib = this.libraryRepo.findLibraryBook(libraryId, bookId);
      if (lib && !lib.deleted_at) return lib.status;
    }
    if (isbn13) {
      const book = this.catalogRepo.findBookByIsbn13(isbn13);
      if (book) {
        const lib = this.libraryRepo.findLibraryBook(libraryId, book.id);
        if (lib && !lib.deleted_at) return lib.status;
      }
    }
    return 'none';
  }

  private buildLocalSeriesOption(sRow: SeriesRow, libraryId: string): VoiceSeriesOption | null {
    const books = this.catalogRepo.listBooksBySeriesId(sRow.id, libraryId);
    const unitary = books.filter((b) => b.is_integral === 0);
    if (unitary.length === 0) return null;

    const volumes: VoiceSeriesVolumeOption[] = [];
    const seenLabels = new Set<string>();
    for (const b of unitary) {
      const eds = this.catalogRepo.listEditionsByBookId(b.id);
      const primaryIsbn = eds[0]?.isbn13 ?? null;
      const volNum = b.volume_number;
      const volLabel = (b.volume_label || (volNum !== null ? String(volNum) : b.title)).trim();
      const dedupeKey = `${b.is_hors_serie ? 'hs' : 'u'}:${normalizeVolumeKey(volNum ?? volLabel)}`;
      if (seenLabels.has(dedupeKey)) continue;
      seenLabels.add(dedupeKey);

      volumes.push({
        volumeNumber: volNum,
        volumeLabel: volLabel,
        title: b.title,
        bookId: b.id,
        isbn13: primaryIsbn,
        coverUrl: b.cover_key ? `/api/covers/${b.cover_key}` : null,
        alreadyStatus: this.lookupHouseholdStatus(libraryId, b.id, primaryIsbn),
        isHorsSerie: b.is_hors_serie === 1,
        source: 'local'
      });
    }

    const sorted = sortVolumes(volumes);
    const coverVol = sorted.find((v) => !v.isHorsSerie && v.coverUrl) ?? sorted.find((v) => v.coverUrl);

    return {
      id: `local:${sRow.id}`,
      seriesId: sRow.id,
      canonicalName: sRow.canonical_name,
      editionSignature: sRow.edition_signature || null,
      mediaFamily: inferSeriesBooksMediaFamily(unitary),
      authors: parseJsonStringArray(sRow.primary_authors_json),
      publisher: unitary.find((b) => b.publisher)?.publisher ?? null,
      wikidataQid: sRow.wikidata_qid,
      coverUrl: coverVol?.coverUrl ?? null,
      volumes: sorted,
      source: 'local'
    };
  }

  private buildExternalSeriesOption(params: {
    id: string;
    canonicalName: string;
    mediaFamily: 'graphic' | 'prose' | 'neutral';
    wikidataQid?: string | null;
    source: 'wikidata' | 'bnf';
    works: GraphSeriesWork[];
    libraryId: string;
  }): VoiceSeriesOption | null {
    const unitary = params.works.filter((w) => !w.isIntegral);
    if (unitary.length === 0) return null;

    const byVolKey = new Map<string, VoiceSeriesVolumeOption>();
    const authorsSet = new Set<string>();
    let firstPublisher: string | null = null;

    for (const w of unitary) {
      for (const a of w.authors ?? []) {
        if (a.trim()) authorsSet.add(a.trim());
      }
      if (!firstPublisher && w.publisher) firstPublisher = w.publisher;

      const volNum = typeof w.volumeNumber === 'number' && Number.isFinite(w.volumeNumber) ? w.volumeNumber : null;
      const volLabel = (w.volumeLabel || (volNum !== null ? String(volNum) : cleanTitle(w.title))).trim();
      const key = `${w.isHorsSerie ? 'hs' : 'u'}:${normalizeVolumeKey(volNum ?? volLabel)}`;
      if (!key) continue;

      const primaryIsbn = w.isbn13s?.[0] ?? null;
      const localMatch = primaryIsbn ? this.catalogRepo.findBookByIsbn13(primaryIsbn) : null;
      const existing = byVolKey.get(key);
      if (existing) {
        if (!existing.isbn13 && primaryIsbn) existing.isbn13 = primaryIsbn;
        if (!existing.bookId && localMatch) existing.bookId = localMatch.id;
        if (!existing.coverUrl && (localMatch?.cover_key || w.coverUrl)) {
          existing.coverUrl = localMatch?.cover_key ? `/api/covers/${localMatch.cover_key}` : (w.coverUrl ?? null);
        }
        continue;
      }

      byVolKey.set(key, {
        volumeNumber: volNum,
        volumeLabel: volLabel,
        title: cleanTitle(w.title),
        bookId: localMatch?.id ?? null,
        isbn13: primaryIsbn,
        coverUrl: localMatch?.cover_key ? `/api/covers/${localMatch.cover_key}` : (w.coverUrl ?? null),
        alreadyStatus: this.lookupHouseholdStatus(params.libraryId, localMatch?.id ?? null, primaryIsbn),
        isHorsSerie: Boolean(w.isHorsSerie),
        source: params.source
      });
    }

    const sorted = sortVolumes(Array.from(byVolKey.values()));
    if (sorted.length === 0) return null;
    const coverVol = sorted.find((v) => !v.isHorsSerie && v.coverUrl) ?? sorted.find((v) => v.coverUrl);

    return {
      id: params.id,
      seriesId: null,
      canonicalName: params.canonicalName,
      editionSignature: null,
      mediaFamily: params.mediaFamily,
      authors: Array.from(authorsSet).slice(0, 4),
      publisher: firstPublisher,
      wikidataQid: params.wikidataQid ?? null,
      coverUrl: coverVol?.coverUrl ?? null,
      volumes: sorted,
      source: params.source
    };
  }

  private ensureRequestedHintVolumes(
    option: VoiceSeriesOption,
    intent: VoiceSeriesRangeIntent
  ): VoiceSeriesOption {
    if (intent.selectionMode !== 'include_list' || !intent.includedVolumes?.length) {
      return option;
    }
    const existingKeys = new Set(
      option.volumes.map((v) => normalizeVolumeKey(v.volumeNumber ?? v.volumeLabel)).filter(Boolean)
    );
    const extra: VoiceSeriesVolumeOption[] = [];
    for (const rawVol of intent.includedVolumes) {
      const norm = normalizeVolumeKey(rawVol);
      if (!norm || existingKeys.has(norm)) continue;
      existingKeys.add(norm);
      const parsedNum = /^\d+$/.test(norm) ? parseInt(norm, 10) : null;
      extra.push({
        volumeNumber: parsedNum,
        volumeLabel: norm,
        title: `${option.canonicalName} — Tome ${norm}`,
        bookId: null,
        isbn13: null,
        coverUrl: null,
        alreadyStatus: 'none',
        isHorsSerie: false,
        source: 'hint'
      });
    }
    if (extra.length === 0) return option;
    return {
      ...option,
      volumes: sortVolumes([...option.volumes, ...extra])
    };
  }

  private async resolveSeriesRangeIntent(
    intent: VoiceSeriesRangeIntent,
    libraryId: string
  ): Promise<VoiceResolvedSeriesItem> {
    const itemId = generateId('vs');
    const cleanSeriesName = extractFranchiseBaseName(intent.series).baseName || intent.series.trim();
    const normSeries = normalizeTextKey(cleanSeriesName);
    const requestedFamily = mapMediaHintToFamily(intent.mediaHint);

    const options: VoiceSeriesOption[] = [];
    const seenOptionIds = new Set<string>();
    const pushOption = (opt: VoiceSeriesOption | null) => {
      if (!opt || opt.volumes.length === 0 || seenOptionIds.has(opt.id)) return;
      seenOptionIds.add(opt.id);
      options.push(this.ensureRequestedHintVolumes(opt, intent));
    };

    // 1. Catalogue Central local SQLite en priorité (instantané, 0 appel réseau)
    const localSearch = this.catalogRepo.searchLocalCatalog({
      seriesNorm: normSeries,
      viewerLibraryId: libraryId,
      limit: 20
    });
    const matchedLocalSeries = localSearch.series.filter((s) => {
      const sBase = extractFranchiseBaseName(s.canonical_name).normalizedKey;
      return sBase === normSeries || tokenOverlapRatio(cleanSeriesName, s.canonical_name) >= 0.7;
    });
    for (const sRow of matchedLocalSeries) {
      pushOption(this.buildLocalSeriesOption(sRow, libraryId));
    }

    const hasStrongLocalMatch = options.some(
      (opt) =>
        opt.source === 'local' &&
        (requestedFamily === 'neutral' || opt.mediaFamily === 'neutral' || opt.mediaFamily === requestedFamily) &&
        (opt.volumes.length >= 4 ||
          (intent.selectionMode === 'include_list' &&
            (intent.includedVolumes ?? []).every((v) =>
              opt.volumes.some((ov) => normalizeVolumeKey(ov.volumeNumber ?? ov.volumeLabel) === normalizeVolumeKey(v))
            )))
    );

    // 2. Si absent localement ou série locale incomplète -> Graphe Wikidata P179/P1545 (lecture seule)
    if (!hasStrongLocalMatch && (this.connectors.wikidata.searchSeriesQids || this.connectors.wikidata.searchSeriesQid)) {
      try {
        const qids = this.connectors.wikidata.searchSeriesQids
          ? await this.connectors.wikidata.searchSeriesQids(cleanSeriesName, requestedFamily)
          : [await this.connectors.wikidata.searchSeriesQid!(cleanSeriesName)].filter((q): q is string => Boolean(q));

        for (const qid of qids.slice(0, 2)) {
          if (options.some((o) => o.wikidataQid === qid)) continue;
          const works = await this.connectors.wikidata.fetchSeriesWorksByQid(qid);
          const filtered = works.filter((w) => {
            if (requestedFamily === 'graphic' && w.contentKind === 'text_only') return false;
            if (requestedFamily === 'prose' && w.contentKind === 'illustrated') return false;
            return !w.isIntegral;
          });
          if (filtered.length > 0) {
            pushOption(
              this.buildExternalSeriesOption({
                id: `wd:${qid}`,
                canonicalName: cleanSeriesName,
                mediaFamily: requestedFamily,
                wikidataQid: qid,
                source: 'wikidata',
                works: filtered,
                libraryId
              })
            );
          }
        }
      } catch {
        // filet de sécurité BnF ci-dessous
      }
    }

    // 3. Filet de sécurité BnF par nom de série (lecture seule) si encore aucune option externe/locale satisfaisante
    if (options.length === 0 && this.connectors.bnf.searchBySeriesName) {
      try {
        const bnfRes = await this.connectors.bnf.searchBySeriesName(cleanSeriesName, intent.author, 60);
        const filtered = (bnfRes.works ?? []).filter((w) => {
          if (requestedFamily === 'graphic' && w.contentKind === 'text_only') return false;
          if (requestedFamily === 'prose' && w.contentKind === 'illustrated') return false;
          return !w.isIntegral;
        });
        if (filtered.length > 0) {
          pushOption(
            this.buildExternalSeriesOption({
              id: `bnf:${normSeries}`,
              canonicalName: cleanSeriesName,
              mediaFamily: requestedFamily,
              source: 'bnf',
              works: filtered,
              libraryId
            })
          );
        }
      } catch {
        // fallback unitaire ci-dessous
      }
    }

    // 4. Fallback ciblé pour `include_list` (ex. trilogie / petite série type "Shiloh tomes 1, 2 et 3")
    if (options.length === 0 && intent.selectionMode === 'include_list' && intent.includedVolumes?.length) {
      const probedVolumes: VoiceSeriesVolumeOption[] = [];
      let detectedName = cleanSeriesName;
      const detectedAuthors = new Set<string>();
      for (const rawVol of intent.includedVolumes.slice(0, MAX_FALLBACK_VOLUME_PROBES)) {
        const volKey = normalizeVolumeKey(rawVol);
        if (!volKey) continue;
        const parsedNum = /^\d+$/.test(volKey) ? parseInt(volKey, 10) : null;
        try {
          const candidates = await this.photoAiService.searchBookCandidates({
            title: cleanSeriesName,
            series: cleanSeriesName,
            volumeNumber: volKey,
            author: intent.author,
            isIntegral: intent.isIntegral
          });
          const best =
            candidates.find(
              (c) =>
                requestedFamily === 'neutral' ||
                classifyCategoryFamily(c.mainCategory) === requestedFamily ||
                classifyCategoryFamily(c.mainCategory) === 'neutral'
            ) ?? candidates[0];

          if (best) {
            if (best.seriesName && tokenOverlapRatio(best.seriesName, cleanSeriesName) >= 0.5) {
              detectedName = best.seriesName;
            }
            for (const a of best.authors ?? []) detectedAuthors.add(a);
            probedVolumes.push({
              volumeNumber: parsedNum,
              volumeLabel: volKey,
              title: best.title,
              bookId: best.bookId ?? null,
              isbn13: best.isbn13,
              coverUrl: best.coverUrl ?? null,
              alreadyStatus: this.lookupHouseholdStatus(libraryId, best.bookId ?? null, best.isbn13),
              isHorsSerie: false,
              source: best.source === 'local' ? 'local' : 'bnf'
            });
            continue;
          }
        } catch {
          // garde un repère hint
        }
        probedVolumes.push({
          volumeNumber: parsedNum,
          volumeLabel: volKey,
          title: `${cleanSeriesName} — Tome ${volKey}`,
          bookId: null,
          isbn13: null,
          coverUrl: null,
          alreadyStatus: 'none',
          isHorsSerie: false,
          source: 'hint'
        });
      }

      if (probedVolumes.some((v) => v.isbn13 || v.bookId)) {
        const sorted = sortVolumes(probedVolumes);
        pushOption({
          id: `probe:${normSeries}`,
          seriesId: null,
          canonicalName: detectedName,
          editionSignature: null,
          mediaFamily: requestedFamily,
          authors: Array.from(detectedAuthors).slice(0, 4),
          publisher: null,
          wikidataQid: null,
          coverUrl: sorted.find((v) => v.coverUrl)?.coverUrl ?? null,
          volumes: sorted,
          source: 'bnf'
        });
      }
    }

    // Trie les options pour mettre le média demandé (`Roman` vs `BD`) et les séries les plus complètes en tête
    options.sort((a, b) => {
      const famScore = (o: VoiceSeriesOption): number => {
        if (requestedFamily === 'neutral') return 0;
        if (o.mediaFamily === requestedFamily) return 2;
        if (o.mediaFamily === 'neutral') return 1;
        return 0;
      };
      const diffFam = famScore(b) - famScore(a);
      if (diffFam !== 0) return diffFam;
      if (a.source === 'local' && b.source !== 'local' && a.volumes.length >= b.volumes.length) return -1;
      if (b.source === 'local' && a.source !== 'local' && b.volumes.length >= a.volumes.length) return 1;
      return b.volumes.length - a.volumes.length;
    });

    const primary = options[0] ?? null;
    if (!primary) {
      return {
        id: itemId,
        kind: 'series',
        rawIntent: intent,
        status: 'unresolved',
        seriesOptions: [],
        selectedSeriesOptionId: null,
        selectedVolumes: [],
        ignored: false,
        warningMessage: null
      };
    }

    const selectedVolumes = computeSelectedVolumesForOption(primary, intent);
    const hasAmbiguity = options.length > 1;
    const status: 'identified' | 'doubt' = hasAmbiguity || intent.confidence === 'low' ? 'doubt' : 'identified';

    return {
      id: itemId,
      kind: 'series',
      rawIntent: intent,
      status,
      seriesOptions: options.slice(0, 5),
      selectedSeriesOptionId: primary.id,
      selectedVolumes,
      ignored: false,
      warningMessage: null
    };
  }

  private async resolveSingleBookIntent(
    intent: VoiceSingleBookIntent,
    libraryId: string
  ): Promise<VoiceResolvedBookItem> {
    const itemId = generateId('vb');
    const requestedFamily = mapMediaHintToFamily(intent.mediaHint);

    let candidates: VoiceBookCandidateOption[] = [];
    try {
      const raw = await this.photoAiService.searchBookCandidates({
        title: intent.title,
        series: intent.series,
        volumeNumber: intent.volumeNumber,
        author: intent.author,
        publisher: intent.publisher,
        isIntegral: intent.isIntegral
      });

      const mapped: VoiceBookCandidateOption[] = raw.map((opt) => ({
        bookId: opt.bookId ?? null,
        isbn13: opt.isbn13,
        title: opt.title,
        seriesName: opt.seriesName ?? null,
        volumeNumber: opt.volumeNumber ?? null,
        authors: opt.authors ?? [],
        publisher: opt.publisher ?? null,
        publishYear: opt.publishYear ?? null,
        coverUrl: opt.coverUrl ?? null,
        isIntegral: opt.isIntegral,
        includedVolumes: opt.includedVolumes,
        mainCategory: opt.mainCategory,
        source: opt.source
      }));

      // Priorise le média demandé si présent
      if (requestedFamily !== 'neutral') {
        mapped.sort((a, b) => {
          const sa = classifyCategoryFamily(a.mainCategory) === requestedFamily ? 1 : 0;
          const sb = classifyCategoryFamily(b.mainCategory) === requestedFamily ? 1 : 0;
          return sb - sa;
        });
      }

      candidates = mapped.slice(0, 6);
    } catch {
      candidates = [];
    }

    const primary = candidates[0] ?? null;
    const alreadyStatus = primary
      ? this.lookupHouseholdStatus(libraryId, primary.bookId ?? null, primary.isbn13)
      : 'none';

    return {
      id: itemId,
      kind: 'book',
      rawIntent: intent,
      status: !primary ? 'unresolved' : candidates.length > 1 || intent.confidence === 'low' ? 'doubt' : 'identified',
      options: candidates,
      selectedOptionIsbn13: primary?.isbn13 ?? null,
      selected: Boolean(primary),
      ignored: false,
      alreadyStatus
    };
  }

  async executeVoiceAnalyzeJob(
    ctx: JobHandlerContext
  ): Promise<{ result: VoiceJobResultPayload; total: number }> {
    const transcript = String(ctx.payload.transcript ?? '').trim();
    const libraryId = ctx.job.library_id ?? '';
    if (!transcript) {
      return { result: { transcript: '', items: [], committedAt: null }, total: 0 };
    }

    if (!this.gemini.extractVoiceIntentsFromText) {
      throw new Error('Le connecteur Gemini ne supporte pas l’analyse vocale.');
    }

    ctx.reportProgress(0, 1, { transcript, items: [], committedAt: null } satisfies VoiceJobResultPayload);
    const entries: VoiceExtractedEntry[] = await this.gemini.extractVoiceIntentsFromText({ transcript });
    if (ctx.isCancelled()) {
      return { result: { transcript, items: [], committedAt: null }, total: 0 };
    }

    const total = Math.max(1, entries.length);
    const items: VoiceResolvedItem[] = [];
    ctx.reportProgress(0, total, { transcript, items, committedAt: null } satisfies VoiceJobResultPayload);

    for (let i = 0; i < entries.length; i++) {
      if (ctx.isCancelled()) break;
      const entry = entries[i];
      const resolved =
        entry.kind === 'series_range'
          ? await this.resolveSeriesRangeIntent(entry, libraryId)
          : await this.resolveSingleBookIntent(entry, libraryId);
      items.push(resolved);
      ctx.reportProgress(i + 1, total, { transcript, items: [...items], committedAt: null } satisfies VoiceJobResultPayload);
    }

    return {
      result: { transcript, items, committedAt: null },
      total: entries.length
    };
  }

  // ==================== ÉTAPE 3 : ARBITRAGE PERSISTÉ & COMMIT LOT ====================

  updateItemArbitration(input: {
    libraryId: string;
    jobId: string;
    itemId: string;
    patch: {
      selectedSeriesOptionId?: string | null;
      selectedVolumes?: string[];
      selectedOptionIsbn13?: string | null;
      selected?: boolean;
      ignored?: boolean;
    };
  }): BackgroundJobView {
    const row = this.assertOwnedJob(input.jobId, input.libraryId);
    const result = this.parseResult(row);
    const target = result.items.find((it) => it.id === input.itemId);
    if (!target) {
      throw new AppError(404, 'VOICE_ITEM_NOT_FOUND', 'Élément de dictée introuvable.');
    }

    if (typeof input.patch.ignored === 'boolean') {
      target.ignored = input.patch.ignored;
    }

    if (target.kind === 'series') {
      if (input.patch.selectedSeriesOptionId !== undefined) {
        const nextOpt = target.seriesOptions.find((o) => o.id === input.patch.selectedSeriesOptionId) ?? null;
        if (nextOpt) {
          target.selectedSeriesOptionId = nextOpt.id;
          // Recalcule la sélection initiale sur le nouveau découpage si aucune sélection explicite fournie
          if (!input.patch.selectedVolumes) {
            target.selectedVolumes = computeSelectedVolumesForOption(nextOpt, target.rawIntent);
          }
        }
      }
      if (Array.isArray(input.patch.selectedVolumes)) {
        const activeOpt = target.seriesOptions.find((o) => o.id === target.selectedSeriesOptionId);
        const allowed = activeOpt ? new Set(activeOpt.volumes.map((v) => v.volumeLabel)) : null;
        target.selectedVolumes = Array.from(
          new Set(
            input.patch.selectedVolumes
              .map((v) => v.trim())
              .filter((v) => Boolean(v) && (!allowed || allowed.has(v)))
          )
        );
      }
    } else {
      if (input.patch.selectedOptionIsbn13 !== undefined) {
        target.selectedOptionIsbn13 = input.patch.selectedOptionIsbn13;
        const opt = target.options.find((o) => o.isbn13 === input.patch.selectedOptionIsbn13) ?? null;
        target.alreadyStatus = opt
          ? this.lookupHouseholdStatus(input.libraryId, opt.bookId ?? null, opt.isbn13)
          : 'none';
      }
      if (typeof input.patch.selected === 'boolean') {
        target.selected = input.patch.selected;
      }
    }

    const now = new Date().toISOString();
    this.jobRepo.updateJobProgress(row.id, row.progress_done, row.progress_total, now, result);
    const updated = this.jobRepo.findJobById(row.id)!;
    this.onJobChanged?.(updated);
    return mapJobRowToView(updated);
  }

  commitVoiceJob(input: {
    userId: string;
    libraryId: string;
    jobId: string;
    targetStatus: 'owned' | 'wish';
    archiveAfterCommit?: boolean;
  }): {
    queued: boolean;
    targetCount: number;
    commitJob?: BackgroundJobView;
    job: BackgroundJobView;
  } {
    const row = this.assertOwnedJob(input.jobId, input.libraryId);
    const result = this.parseResult(row);

    let targetCount = 0;
    for (const item of result.items) {
      if (item.ignored) continue;
      if (item.kind === 'series') {
        if (item.selectedSeriesOptionId) {
          targetCount += item.selectedVolumes.length;
        }
      } else if (item.selected && item.selectedOptionIsbn13) {
        targetCount += 1;
      }
    }

    if (targetCount === 0) {
      return { queued: false, targetCount: 0, job: mapJobRowToView(row) };
    }

    const now = new Date().toISOString();
    const commitRow = this.jobRepo.createJob({
      id: generateId('vcommit'),
      type: 'voice_commit',
      userId: input.userId,
      libraryId: input.libraryId,
      payload: {
        voiceJobId: row.id,
        targetStatus: input.targetStatus,
        archiveAfterCommit: Boolean(input.archiveAfterCommit)
      },
      progressTotal: targetCount,
      now
    });
    this.onJobChanged?.(commitRow);

    return {
      queued: true,
      targetCount,
      commitJob: mapJobRowToView(commitRow),
      job: mapJobRowToView(row)
    };
  }

  private async resolveVolumeIsbnForCommit(
    seriesOpt: VoiceSeriesOption,
    vol: VoiceSeriesVolumeOption
  ): Promise<string | null> {
    if (vol.isbn13) return vol.isbn13;

    // 1. BookIdentifierService (Étage 1 : BnF + SUDOC + Wikidata + Inventaire + GB/OL)
    if (vol.volumeNumber !== null) {
      try {
        const isbns = await this.bookIdentifier.findRankedIsbnsForSeriesVolume(
          {
            seriesName: seriesOpt.canonicalName,
            title: vol.title,
            volumeNumber: vol.volumeNumber,
            authors: seriesOpt.authors,
            mediaFamily: seriesOpt.mediaFamily,
            isIntegral: false
          },
          3
        );
        if (isbns.length > 0) return isbns[0];
      } catch {
        // continue
      }

      // 2. Repli direct BnF par série + numéro
      if (this.connectors.bnf.searchSeriesVolume) {
        try {
          const hits = await this.connectors.bnf.searchSeriesVolume(
            seriesOpt.canonicalName,
            vol.volumeNumber,
            seriesOpt.authors[0]
          );
          const valid = hits.find((h) => !h.isIntegral && h.isbn13s.length > 0);
          if (valid) return valid.isbn13s[0];
        } catch {
          // continue
        }
      }
    }

    // 3. Repli recherche texte candidats
    try {
      const candidates = await this.photoAiService.searchBookCandidates({
        title: vol.title,
        series: seriesOpt.canonicalName,
        volumeNumber: vol.volumeNumber !== null ? String(vol.volumeNumber) : vol.volumeLabel,
        author: seriesOpt.authors[0]
      });
      if (candidates[0]?.isbn13) return candidates[0].isbn13;
    } catch {
      // aucun ISBN trouvé
    }

    return null;
  }

  async executeVoiceCommitJob(
    ctx: JobHandlerContext
  ): Promise<{
    result: { voiceJobId: string; committedCount: number; unresolvedLabels: string[] };
    total: number;
  }> {
    const voiceJobId = String(ctx.payload.voiceJobId ?? '');
    const targetStatus: 'owned' | 'wish' = ctx.payload.targetStatus === 'wish' ? 'wish' : 'owned';
    const archiveAfterCommit = Boolean(ctx.payload.archiveAfterCommit);
    const userId = ctx.job.user_id ?? '';
    const libraryId = ctx.job.library_id ?? '';

    const voiceRow = this.jobRepo.findJobById(voiceJobId);
    if (!voiceRow || voiceRow.library_id !== libraryId) {
      return { result: { voiceJobId, committedCount: 0, unresolvedLabels: [] }, total: 0 };
    }

    const result = this.parseResult(voiceRow);

    interface CommitTask {
      label: string;
      bookId?: string | null;
      isbn13?: string | null;
      seriesOpt?: VoiceSeriesOption;
      vol?: VoiceSeriesVolumeOption;
      bookItem?: VoiceResolvedBookItem;
      seriesItem?: VoiceResolvedSeriesItem;
    }

    const tasks: CommitTask[] = [];
    for (const item of result.items) {
      if (item.ignored) continue;
      if (item.kind === 'series') {
        const opt = item.seriesOptions.find((o) => o.id === item.selectedSeriesOptionId);
        if (!opt) continue;
        const selectedSet = new Set(item.selectedVolumes);
        for (const vol of opt.volumes) {
          if (!selectedSet.has(vol.volumeLabel)) continue;
          tasks.push({
            label: `${opt.canonicalName} #${vol.volumeLabel}`,
            bookId: vol.bookId ?? null,
            isbn13: vol.isbn13 ?? null,
            seriesOpt: opt,
            vol,
            seriesItem: item
          });
        }
      } else if (item.selected && item.selectedOptionIsbn13) {
        const opt = item.options.find((o) => o.isbn13 === item.selectedOptionIsbn13);
        tasks.push({
          label: opt?.title ?? item.rawIntent.title,
          bookId: opt?.bookId ?? null,
          isbn13: item.selectedOptionIsbn13,
          bookItem: item
        });
      }
    }

    const total = tasks.length;
    let done = 0;
    let committedCount = 0;
    const unresolvedLabels: string[] = [];

    // 1. Voie ultra-rapide : les ouvrages déjà présents dans le Catalogue Central local (bookId connu)
    const localBookTasks = tasks.filter((t) => Boolean(t.bookId));
    if (localBookTasks.length > 0 && !ctx.isCancelled()) {
      const localIds = Array.from(new Set(localBookTasks.map((t) => t.bookId!)));
      const batch = this.libraryService.applyBatchStatus({
        libraryId,
        userId,
        bookIds: localIds,
        status: targetStatus
      });
      const updatedSet = new Set(batch.updatedIds);
      for (const task of localBookTasks) {
        done += 1;
        if (task.bookId && updatedSet.has(task.bookId)) {
          committedCount += 1;
          if (task.vol) task.vol.alreadyStatus = targetStatus;
          if (task.bookItem) {
            task.bookItem.alreadyStatus = targetStatus;
            task.bookItem.committedBookId = task.bookId;
          }
          if (task.seriesItem) {
            task.seriesItem.committedCount = (task.seriesItem.committedCount ?? 0) + 1;
          }
        }
      }
      ctx.reportProgress(done, total, { voiceJobId, committedCount, unresolvedLabels });
    }

    // 2. Voie externe : résolution ISBN + ingestion 3 étages par petits lots parallèles (concurrence 3)
    const externalTasks = tasks.filter((t) => !t.bookId);
    const CONCURRENCY = 3;
    for (let offset = 0; offset < externalTasks.length; offset += CONCURRENCY) {
      if (ctx.isCancelled()) break;
      const slice = externalTasks.slice(offset, offset + CONCURRENCY);
      await Promise.all(
        slice.map(async (task) => {
          try {
            let isbn = task.isbn13 ?? null;
            if (!isbn && task.seriesOpt && task.vol) {
              isbn = await this.resolveVolumeIsbnForCommit(task.seriesOpt, task.vol);
            }
            if (!isbn) {
              unresolvedLabels.push(task.label);
              return;
            }
            const res = await this.ingestionService.resolveIsbns({
              rawIsbns: [isbn],
              channel: 'voice_ai',
              action: targetStatus,
              userId,
              libraryId
            });
            const book = res.results[0]?.book;
            if (book) {
              committedCount += 1;
              if (task.vol) {
                task.vol.bookId = book.id;
                task.vol.isbn13 = isbn;
                task.vol.alreadyStatus = targetStatus;
                if (book.coverUrl && !task.vol.coverUrl) task.vol.coverUrl = book.coverUrl;
              }
              if (task.bookItem) {
                task.bookItem.alreadyStatus = targetStatus;
                task.bookItem.committedBookId = book.id;
              }
              if (task.seriesItem) {
                task.seriesItem.committedCount = (task.seriesItem.committedCount ?? 0) + 1;
              }
            } else {
              unresolvedLabels.push(task.label);
            }
          } catch {
            unresolvedLabels.push(task.label);
          } finally {
            done += 1;
          }
        })
      );
      ctx.reportProgress(done, total, { voiceJobId, committedCount, unresolvedLabels });
    }

    const now = new Date().toISOString();
    result.committedAt = now;
    result.committedCount = committedCount;
    result.unresolvedLabels = unresolvedLabels;
    this.jobRepo.updateJobProgress(voiceRow.id, voiceRow.progress_done, voiceRow.progress_total, now, result);
    if (archiveAfterCommit) {
      this.jobRepo.archiveJob(voiceRow.id, now);
    }
    const updatedVoice = this.jobRepo.findJobById(voiceRow.id);
    if (updatedVoice) this.onJobChanged?.(updatedVoice);

    return {
      result: { voiceJobId, committedCount, unresolvedLabels },
      total
    };
  }

  archiveVoiceJob(input: { libraryId: string; jobId: string }): BackgroundJobView {
    const row = this.assertOwnedJob(input.jobId, input.libraryId);
    const updated = this.jobRepo.archiveJob(row.id, new Date().toISOString()) ?? row;
    this.onJobChanged?.(updated);
    return mapJobRowToView(updated);
  }
}
