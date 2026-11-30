// src/server/services/manual-book-match.service.ts
// Rattrapage nocturne DRY des livres créés manuellement (fenêtre 60 jours, cooldown 7 jours, 0 appel Google Books) :
// - Réutilise exactement TextBookResolverService (allowGoogleBooks: false, excludeManualBooks: true)
// - Réutilise le garde-fou partagé isCandidateMatchAcceptable
// - Réutilise LibraryService.replaceBookInLibrary pour une fusion atomique 100 % sans perte.

import { isCandidateMatchAcceptable } from '../../shared/bibliographic/candidate-match.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import { normalizeSeriesNumber } from '../../shared/bibliographic/text-normalize.util';
import type {
  BookView,
  LibraryBookOverrides,
  ManualBookMatchCandidateSnapshot,
  ManualBookMatchSuggestionView
} from '../../shared/types/domain.types';
import { AppError } from '../middleware/error.middleware';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { LogRepository } from '../repositories/log.repo';
import type { ManualBookMatchRepository } from '../repositories/manual-match.repo';
import type { IngestionService } from './acquisition/ingestion.service';
import type { ResolvedBookCandidate, TextBookResolverService } from './acquisition/text-book-resolver.service';
import type { CoverService } from './cover.service';
import type { LibraryService } from './library.service';

export const MANUAL_MATCH_WINDOW_DAYS = 60;
export const MANUAL_MATCH_COOLDOWN_DAYS = 7;
export const MANUAL_MATCH_NIGHTLY_LIMIT = 15;

export interface ManualBookMatchSweepReport {
  checkedCount: number;
  foundCount: number;
  skippedCount: number;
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

function parseVolumeInt(raw: string | number | null | undefined): number | null {
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : null;
  const norm = normalizeSeriesNumber(raw);
  if (!norm || !/^\d+$/.test(norm)) return null;
  const n = parseInt(norm, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function toCandidateSnapshot(cand: ResolvedBookCandidate, coverUrlOverride?: string | null): ManualBookMatchCandidateSnapshot {
  return {
    isbn13: cand.isbn13,
    title: cand.title,
    subtitle: cand.subtitle ?? null,
    seriesName: cand.seriesName ?? null,
    volumeNumber: parseVolumeInt(cand.volumeNumber),
    authors: cand.authors,
    publisher: cand.publisher ?? null,
    publishYear: cand.publishYear ?? null,
    mainCategory: cand.mainCategory ?? 'Autre',
    coverUrl: coverUrlOverride ?? cand.coverUrl ?? null,
    isIntegral: Boolean(cand.isIntegral),
    includedVolumes: cand.includedVolumes ?? [],
    source: cand.source
  };
}

export class ManualBookMatchService {
  private readonly manualMatchRepo: ManualBookMatchRepository;
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly textBookResolver: TextBookResolverService;
  private readonly ingestionService: IngestionService;
  private readonly libraryService: LibraryService;
  private readonly coverService?: CoverService;
  private readonly logRepo?: LogRepository;

  constructor(deps: {
    manualMatchRepo: ManualBookMatchRepository;
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    textBookResolver: TextBookResolverService;
    ingestionService: IngestionService;
    libraryService: LibraryService;
    coverService?: CoverService;
    logRepo?: LogRepository;
  }) {
    this.manualMatchRepo = deps.manualMatchRepo;
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.textBookResolver = deps.textBookResolver;
    this.ingestionService = deps.ingestionService;
    this.libraryService = deps.libraryService;
    this.coverService = deps.coverService;
    this.logRepo = deps.logRepo;
  }

  /**
   * Passe de rattrapage nocturne (ou forcée depuis /admin pour test DEV) :
   * - Cible uniquement les fiches manuelles créées depuis <= 60 jours ;
   * - Respecte un cooldown de 7 jours par livre (sauf `force: true`) ;
   * - Interroge uniquement le Catalogue Central + sources gratuites (`allowGoogleBooks: false` => 0 quota GB) ;
   * - Enregistre une proposition `pending` à valider par l'utilisateur (zéro auto-fusion silencieuse).
   */
  async runCatchupPass(options?: {
    nowDate?: Date;
    force?: boolean;
    limit?: number;
  }): Promise<ManualBookMatchSweepReport> {
    const nowDate = options?.nowDate ?? new Date();
    const nowIso = nowDate.toISOString();
    const force = Boolean(options?.force);
    const limit = Math.max(1, Math.min(50, options?.limit ?? (force ? 25 : MANUAL_MATCH_NIGHTLY_LIMIT)));

    const createdCutoffIso = new Date(
      nowDate.getTime() - MANUAL_MATCH_WINDOW_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();
    const cooldownCutoffIso = new Date(
      nowDate.getTime() - MANUAL_MATCH_COOLDOWN_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();

    const eligible = this.manualMatchRepo.listEligibleManualBooks({
      createdCutoffIso,
      cooldownCutoffIso,
      force,
      limit
    });

    let checkedCount = 0;
    let foundCount = 0;
    let skippedCount = 0;

    for (const row of eligible) {
      const bookRow = this.catalogRepo.findBookById(row.book_id);
      const libRow = this.libraryRepo.findLibraryBook(row.library_id, row.book_id);
      if (!bookRow || bookRow.source_origin !== 'manual' || !libRow || libRow.deleted_at) {
        skippedCount++;
        continue;
      }

      const merged = this.ingestionService.buildMergedBookView(bookRow, libRow);
      const rejectedIsbns = parseJsonStringArray(row.rejected_isbns_json);
      const excludeIsbns = new Set<string>(rejectedIsbns);

      const cleanIsbn = merged.primaryIsbn13 ? isbnUtil.normalizeToIsbn13(merged.primaryIsbn13) : null;
      const hasSearchText = Boolean(merged.title?.trim() || merged.seriesName?.trim());
      if (!cleanIsbn && !hasSearchText) {
        skippedCount++;
        continue;
      }

      checkedCount++;

      try {
        const resolution = await this.textBookResolver.resolve({
          isbn: cleanIsbn ?? undefined,
          title: merged.title || undefined,
          series: merged.seriesName || undefined,
          volumeNumber: merged.volumeNumber != null ? String(merged.volumeNumber) : undefined,
          author: merged.authors.slice(0, 2).join(', ') || undefined,
          publisher: merged.publisher || undefined,
          isIntegral: merged.isIntegral || undefined,
          mediaHint: merged.mainCategory !== 'Autre' ? merged.mainCategory : undefined,
          mode: 'fast',
          skipCoverHydration: true,
          allowGoogleBooks: false,
          excludeManualBooks: true,
          excludeIsbns: excludeIsbns.size > 0 ? excludeIsbns : undefined
        });

        let best: ResolvedBookCandidate | null = null;
        if (!resolution.approximateMatch) {
          if (cleanIsbn) {
            best =
              resolution.options.find(
                (opt) =>
                  !excludeIsbns.has(opt.isbn13) &&
                  (opt.isbn13 === cleanIsbn || (opt.siblingIsbns ?? []).includes(cleanIsbn))
              ) ?? null;
          }
          if (!best) {
            best =
              resolution.options.find(
                (opt) =>
                  !excludeIsbns.has(opt.isbn13) &&
                  isCandidateMatchAcceptable(
                    {
                      title: merged.title,
                      series: merged.seriesName,
                      volumeNumber: merged.volumeNumber,
                      authors: merged.authors,
                      isIntegral: merged.isIntegral
                    },
                    opt,
                    { allowGenericSeriesVolumeTitle: true }
                  )
              ) ?? null;
          }
        }

        if (!best) {
          this.manualMatchRepo.recordCheckedNoMatch(row.library_id, row.book_id, nowIso);
          continue;
        }

        // Hydratation légère de la couverture du seul candidat retenu afin d'offrir une comparaison visuelle claire dans la modale
        let coverUrl = best.coverUrl ?? null;
        if (!coverUrl && this.coverService) {
          try {
            const stored = await this.coverService.resolveBestCoverFromCascade({
              isbn13: best.isbn13,
              candidateUrls: [],
              skipTitleFallback: true
            });
            if (stored) {
              coverUrl = `/api/covers/${stored.coverKey}`;
            }
          } catch {
            // couverture optionnelle pour l'aperçu
          }
        }

        const snapshot = toCandidateSnapshot(best, coverUrl);
        this.manualMatchRepo.recordPendingMatch({
          libraryId: row.library_id,
          manualBookId: row.book_id,
          candidateIsbn13: best.isbn13,
          candidateSnapshotJson: JSON.stringify(snapshot),
          nowIso
        });
        foundCount++;
      } catch {
        this.manualMatchRepo.recordCheckedNoMatch(row.library_id, row.book_id, nowIso);
      }
    }

    if (this.logRepo && (checkedCount > 0 || force)) {
      this.logRepo.append({
        traceId: `manual_match_${nowIso.slice(0, 10)}`,
        channel: 'cron',
        stage: 'manual_book_matches',
        step: 'complete',
        status: 'ok',
        summary: `Rattrapage fiches manuelles : ${checkedCount} vérifiée(s), ${foundCount} correspondance(s) proposée(s) (0 Google Books).`,
        payload: { checkedCount, foundCount, skippedCount, force },
        now: nowIso
      });
    }

    return { checkedCount, foundCount, skippedCount };
  }

  /**
   * Liste toutes les correspondances en attente de décision pour un foyer.
   */
  listPendingForLibrary(libraryId: string): ManualBookMatchSuggestionView[] {
    const rows = this.manualMatchRepo.listPendingForLibrary(libraryId);
    const out: ManualBookMatchSuggestionView[] = [];

    for (const row of rows) {
      if (!row.candidate_snapshot_json) continue;
      let candidate: ManualBookMatchCandidateSnapshot | null = null;
      try {
        candidate = JSON.parse(row.candidate_snapshot_json) as ManualBookMatchCandidateSnapshot;
      } catch {
        candidate = null;
      }
      if (!candidate || !candidate.isbn13) continue;

      const bookRow = this.catalogRepo.findBookById(row.manual_book_id);
      const libRow = this.libraryRepo.findLibraryBook(libraryId, row.manual_book_id);
      if (!bookRow || bookRow.source_origin !== 'manual' || !libRow || libRow.deleted_at) continue;

      const merged = this.ingestionService.buildMergedBookView(bookRow, libRow);
      out.push({
        manualBookId: bookRow.id,
        foundAt: row.found_at ?? row.updated_at,
        manualBook: {
          id: merged.id,
          title: merged.title,
          seriesName: merged.seriesName,
          volumeNumber: merged.volumeNumber,
          authors: merged.authors,
          publisher: merged.publisher,
          publishYear: merged.publishYear,
          primaryIsbn13: merged.primaryIsbn13,
          mainCategory: merged.mainCategory,
          coverKey: merged.coverKey,
          coverUrl: merged.coverUrl,
          isIntegral: merged.isIntegral,
          includedVolumes: merged.includedVolumes,
          ownershipStatus: merged.ownershipStatus,
          createdAt: bookRow.created_at
        },
        candidate
      });
    }

    return out;
  }

  /**
   * Fusionne une fiche manuelle avec l'ouvrage officiel validé par l'utilisateur (ou un autre ISBN choisi via BookLookupModal)
   * en réutilisant exactement `LibraryService.replaceBookInLibrary` (100 % DRY, sans perte de données perso).
   */
  async acceptAndMerge(input: {
    libraryId: string;
    userId: string;
    manualBookId: string;
    targetIsbn13?: string;
    overrides?: LibraryBookOverrides;
  }): Promise<{ oldBookId: string; book: BookView }> {
    const existing = this.manualMatchRepo.findByLibraryAndBook(input.libraryId, input.manualBookId);
    const isbnToUse = input.targetIsbn13?.trim() || existing?.candidate_isbn13 || '';
    if (!isbnToUse) {
      throw new AppError(404, 'MANUAL_MATCH_NOT_FOUND', 'Aucune correspondance catalogue en attente pour cette fiche.');
    }

    const replaced = await this.libraryService.replaceBookInLibrary({
      libraryId: input.libraryId,
      userId: input.userId,
      oldBookId: input.manualBookId,
      targetIsbn13: isbnToUse,
      overrides: input.overrides,
      deleteOrphanManual: true
    });

    // Si l'ancienne fiche manuelle n'a pas été supprimée (ex. encore référencée par un autre foyer admin),
    // marquer la proposition comme acceptée pour ce foyer.
    if (this.catalogRepo.findBookById(input.manualBookId)) {
      this.manualMatchRepo.markAccepted(input.libraryId, input.manualBookId, new Date().toISOString());
    }

    return replaced;
  }

  /**
   * Rejette la correspondance proposée ("Ce n'est pas le bon livre") :
   * mémorise l'ISBN rejeté dans `rejected_isbns_json` afin que le CRON ne le repropose jamais.
   */
  rejectSuggestion(libraryId: string, manualBookId: string): { ok: true } {
    const existing = this.manualMatchRepo.findByLibraryAndBook(libraryId, manualBookId);
    const rejected = parseJsonStringArray(existing?.rejected_isbns_json);
    if (existing?.candidate_isbn13) {
      rejected.push(existing.candidate_isbn13);
    }
    this.manualMatchRepo.rejectCandidate(libraryId, manualBookId, rejected, new Date().toISOString());
    return { ok: true };
  }

  /**
   * Coupe définitivement le suivi CRON pour cette fiche manuelle ("Ne plus rechercher").
   */
  muteManualBook(libraryId: string, manualBookId: string): { ok: true } {
    const bookRow = this.catalogRepo.findBookById(manualBookId);
    if (!bookRow || bookRow.source_origin !== 'manual') {
      throw new AppError(404, 'BOOK_NOT_FOUND', 'Fiche manuelle introuvable.');
    }
    this.manualMatchRepo.markMuted(libraryId, manualBookId, new Date().toISOString());
    return { ok: true };
  }
}
