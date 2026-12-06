// src/server/services/acquisition/series-volume-commit.service.ts
// Service partagé DRY de validation / ajout en lot des tomes sélectionnés d'une série (Recherche texte, Photo IA, Dictée vocale) :
// 1. Voie ultra-rapide locale pour les tomes déjà présents en Catalogue Central (`bookId`),
// 2. Résolution ISBN-13 (BookIdentifierService -> BnF -> TextBookResolverService) + ingestion 3 étages en concurrence bornée (3).

import { buildEditionLineage } from '../../../shared/bibliographic/edition-lineage.util';
import type { AcquisitionChannel, VoiceSeriesOption, VoiceSeriesVolumeOption } from '../../../shared/types/domain.types';
import type { BibliographicConnectors } from '../../connectors/types';
import type { LibraryService } from '../library.service';
import type { BookIdentifierService } from './book-identifier.service';
import type { IngestionService } from './ingestion.service';
import { matchesSeriesEditionConstraint } from './series-discovery.service';
import type { TextBookResolverService } from './text-book-resolver.service';

export interface SeriesCommitContext {
  canonicalName: string;
  authors: string[];
  publisher?: string | null;
  collectionName?: string | null;
  editionSignature?: string | null;
  mediaFamily: 'graphic' | 'prose' | 'neutral';
}

export interface SeriesCommitVolumeTarget {
  volumeNumber: number | null;
  volumeLabel: string;
  title: string;
  bookId?: string | null;
  isbn13?: string | null;
}

export interface SeriesVolumeCommitOutcome {
  committedCount: number;
  unresolvedLabels: string[];
  committedBookIds: string[];
  resolvedByVolumeLabel: Record<string, { bookId: string; isbn13: string | null; coverUrl: string | null }>;
}

export class SeriesVolumeCommitService {
  private readonly connectors: BibliographicConnectors;
  private readonly bookIdentifier: BookIdentifierService;
  private readonly textBookResolver: TextBookResolverService;
  private readonly ingestionService: IngestionService;
  private readonly libraryService: LibraryService;

  constructor(deps: {
    connectors: BibliographicConnectors;
    bookIdentifier: BookIdentifierService;
    textBookResolver: TextBookResolverService;
    ingestionService: IngestionService;
    libraryService: LibraryService;
  }) {
    this.connectors = deps.connectors;
    this.bookIdentifier = deps.bookIdentifier;
    this.textBookResolver = deps.textBookResolver;
    this.ingestionService = deps.ingestionService;
    this.libraryService = deps.libraryService;
  }

  /**
   * Résout le meilleur ISBN-13 français pour un tome de série n'ayant pas encore d'ISBN connu,
   * en privilégiant la lignée éditoriale du découpage choisi.
   */
  async resolveVolumeIsbn(
    seriesCtx: SeriesCommitContext,
    vol: SeriesCommitVolumeTarget,
    extraHints?: { publisher?: string | null; collection?: string | null }
  ): Promise<string | null> {
    if (vol.isbn13) return vol.isbn13;

    const preferredPub = seriesCtx.publisher || extraHints?.publisher || null;
    const preferredCol = seriesCtx.collectionName || seriesCtx.editionSignature || extraHints?.collection || null;
    const preferredEdition =
      preferredPub || preferredCol
        ? buildEditionLineage({ publisher: preferredPub, collectionName: preferredCol })
        : null;

    if (vol.volumeNumber !== null) {
      try {
        const isbns = await this.bookIdentifier.findRankedIsbnsForSeriesVolume(
          {
            seriesName: seriesCtx.canonicalName,
            title: vol.title,
            volumeNumber: vol.volumeNumber,
            authors: seriesCtx.authors,
            mediaFamily: seriesCtx.mediaFamily,
            isIntegral: false,
            preferredEdition,
            deepEditionSearch: Boolean(preferredEdition)
          },
          3
        );
        if (isbns.length > 0) return isbns[0];
      } catch {
        // continue
      }

      if (this.connectors.bnf.searchSeriesVolume) {
        try {
          const hits = await this.connectors.bnf.searchSeriesVolume(
            seriesCtx.canonicalName,
            vol.volumeNumber,
            seriesCtx.authors[0]
          );
          const preferredHit = preferredEdition
            ? hits.find(
                (h) =>
                  !h.isIntegral &&
                  h.isbn13s.length > 0 &&
                  matchesSeriesEditionConstraint(
                    { publisher: h.publisher, collectionName: h.collectionName },
                    preferredPub ?? undefined,
                    preferredCol ?? undefined
                  )
              )
            : null;
          const valid = preferredHit ?? hits.find((h) => !h.isIntegral && h.isbn13s.length > 0);
          if (valid) return valid.isbn13s[0];
        } catch {
          // continue
        }
      }
    }

    try {
      const candidates = await this.textBookResolver.searchCandidates({
        title: vol.title,
        series: seriesCtx.canonicalName,
        volumeNumber: vol.volumeNumber !== null ? String(vol.volumeNumber) : vol.volumeLabel,
        author: seriesCtx.authors[0],
        publisher: preferredPub ?? undefined,
        collection: preferredCol ?? undefined,
        mode: 'fast',
        skipCoverHydration: true
      });
      if (candidates[0]?.isbn13) return candidates[0].isbn13;
    } catch {
      // aucun ISBN trouvé
    }

    return null;
  }

  /**
   * Ajoute / marque en collection ou wishlist une liste de tomes issus d'un découpage de série.
   */
  async commitVolumes(input: {
    userId: string;
    libraryId: string;
    channel: AcquisitionChannel;
    targetStatus: 'owned' | 'wish';
    series: SeriesCommitContext;
    volumes: SeriesCommitVolumeTarget[];
    isCancelled?: () => boolean;
    onProgress?: (done: number, total: number, committed: number) => void;
  }): Promise<SeriesVolumeCommitOutcome> {
    const total = input.volumes.length;
    let done = 0;
    let committedCount = 0;
    const unresolvedLabels: string[] = [];
    const committedBookIds: string[] = [];
    const resolvedByVolumeLabel: SeriesVolumeCommitOutcome['resolvedByVolumeLabel'] = {};

    // 1. Voie rapide locale : ouvrages déjà présents dans le Catalogue Central (`bookId` connu)
    const localTargets = input.volumes.filter((v) => Boolean(v.bookId));
    if (localTargets.length > 0 && !input.isCancelled?.()) {
      const localIds = Array.from(new Set(localTargets.map((v) => v.bookId!)));
      const batch = this.libraryService.applyBatchStatus({
        libraryId: input.libraryId,
        userId: input.userId,
        bookIds: localIds,
        status: input.targetStatus,
        skipActivityLog: true
      });
      const updatedSet = new Set(batch.updatedIds);
      for (const vol of localTargets) {
        done += 1;
        if (vol.bookId && updatedSet.has(vol.bookId)) {
          committedCount += 1;
          committedBookIds.push(vol.bookId);
          resolvedByVolumeLabel[vol.volumeLabel] = {
            bookId: vol.bookId,
            isbn13: vol.isbn13 ?? null,
            coverUrl: null
          };
        }
      }
      input.onProgress?.(done, total, committedCount);
    }

    // 2. Voie externe : résolution ISBN + ingestion 3 étages par lots parallèles de 3
    const externalTargets = input.volumes.filter((v) => !v.bookId);
    const CONCURRENCY = 3;
    for (let offset = 0; offset < externalTargets.length; offset += CONCURRENCY) {
      if (input.isCancelled?.()) break;
      const slice = externalTargets.slice(offset, offset + CONCURRENCY);
      await Promise.all(
        slice.map(async (vol) => {
          const label = `${input.series.canonicalName} #${vol.volumeLabel}`;
          try {
            const isbn = await this.resolveVolumeIsbn(input.series, vol);
            if (!isbn) {
              unresolvedLabels.push(label);
              return;
            }
            const res = await this.ingestionService.resolveIsbns({
              rawIsbns: [isbn],
              channel: input.channel,
              action: input.targetStatus,
              userId: input.userId,
              libraryId: input.libraryId,
              skipActivityLog: true
            });
            const book = res.results[0]?.book;
            if (book) {
              committedCount += 1;
              committedBookIds.push(book.id);
              resolvedByVolumeLabel[vol.volumeLabel] = {
                bookId: book.id,
                isbn13: isbn,
                coverUrl: book.coverUrl ?? null
              };
            } else {
              unresolvedLabels.push(label);
            }
          } catch {
            unresolvedLabels.push(label);
          } finally {
            done += 1;
          }
        })
      );
      input.onProgress?.(done, total, committedCount);
    }

    return {
      committedCount,
      unresolvedLabels,
      committedBookIds,
      resolvedByVolumeLabel
    };
  }
}

export function seriesOptionToCommitContext(opt: VoiceSeriesOption): SeriesCommitContext {
  return {
    canonicalName: opt.canonicalName,
    authors: opt.authors,
    publisher: opt.publisher ?? null,
    collectionName: opt.collectionName ?? null,
    editionSignature: opt.editionSignature ?? null,
    mediaFamily: opt.mediaFamily
  };
}

export function volumeOptionToCommitTarget(vol: VoiceSeriesVolumeOption): SeriesCommitVolumeTarget {
  return {
    volumeNumber: vol.volumeNumber,
    volumeLabel: vol.volumeLabel,
    title: vol.title,
    bookId: vol.bookId ?? null,
    isbn13: vol.isbn13 ?? null
  };
}
