// src/server/services/sync.service.ts
// Protocole de synchronisation hors-ligne strict : PUSH outbox d'abord (LWW par timestamp, tolérant aux bookId supprimés), PULL delta ensuite.

import crypto from 'node:crypto';
import type { SyncOutboxOperation } from '../../shared/schemas';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { LoanRepository } from '../repositories/loan.repo';
import type { ReadingRepository } from '../repositories/reading.repo';
import type { ShelfRepository } from '../repositories/shelf.repo';
import type { IngestionService } from './acquisition/ingestion.service';
import type { HouseholdActivityService } from './household-activity.service';
import type { LibraryService, SyncPullPayload } from './library.service';

export interface SyncPushOpOutcome {
  id: string;
  applied: boolean;
  reason?: string;
}

export interface SyncPushResult {
  serverTime: string;
  results: SyncPushOpOutcome[];
}

export class SyncService {
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly loanRepo: LoanRepository;
  private readonly readingRepo: ReadingRepository;
  private readonly shelfRepo?: ShelfRepository;
  private readonly ingestionService: IngestionService;
  private readonly libraryService: LibraryService;
  private readonly activityService?: HouseholdActivityService;

  constructor(deps: {
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    loanRepo: LoanRepository;
    readingRepo: ReadingRepository;
    shelfRepo?: ShelfRepository;
    ingestionService: IngestionService;
    libraryService: LibraryService;
    activityService?: HouseholdActivityService;
  }) {
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.loanRepo = deps.loanRepo;
    this.readingRepo = deps.readingRepo;
    this.shelfRepo = deps.shelfRepo;
    this.ingestionService = deps.ingestionService;
    this.libraryService = deps.libraryService;
    this.activityService = deps.activityService;
  }

  /**
   * Étape 1 à la reconnexion : applique toute l'outbox offline dans l'ordre chronologique.
   * En cas de conflit simultané entre 2 membres sur le même champ, le timestamp le plus récent gagne (Last-Write-Wins).
   * Une opération pointant vers un `bookId` inexistant est proprement marquée `book_not_found` sans jamais bloquer le lot.
   */
  async pushOutbox(input: {
    libraryId: string;
    userId: string;
    operations: SyncOutboxOperation[];
  }): Promise<SyncPushResult> {
    const ordered = [...input.operations].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const results: SyncPushOpOutcome[] = [];

    for (const op of ordered) {
      try {
        if (op.op === 'SET_STATUS') {
          const bookRow = this.catalogRepo.findAccessibleBookById(op.bookId, input.libraryId);
          if (!bookRow) {
            results.push({ id: op.id, applied: false, reason: 'book_not_found' });
            continue;
          }
          const res = this.libraryRepo.upsertLibraryBookStatusLww({
            libraryId: input.libraryId,
            bookId: op.bookId,
            status: op.status,
            wishedByUserId: op.status === 'wish' ? input.userId : null,
            timestamp: op.timestamp
          });
          if (res.applied) {
            this.activityService?.record({
              libraryId: input.libraryId,
              actorUserId: input.userId,
              actionType:
                op.status === 'owned'
                  ? 'book_added_owned'
                  : op.status === 'wish'
                    ? 'book_added_wish'
                    : 'book_removed',
              category: 'books',
              targetType: 'book',
              targetId: bookRow.id,
              targetLabel: bookRow.title,
              details: { offlineSync: true },
              now: op.timestamp
            });
          }
          results.push({
            id: op.id,
            applied: res.applied,
            reason: res.applied ? undefined : 'stale_timestamp_lww'
          });
        } else if (op.op === 'LEND') {
          const bookRow = this.catalogRepo.findAccessibleBookById(op.bookId, input.libraryId);
          if (!bookRow) {
            results.push({ id: op.id, applied: false, reason: 'book_not_found' });
            continue;
          }
          const latest = this.loanRepo.findLatestLoanByBook(input.libraryId, op.bookId);
          if (latest && latest.updated_at > op.timestamp) {
            results.push({ id: op.id, applied: false, reason: 'stale_timestamp_lww' });
          } else {
            this.loanRepo.createLoan({
              id: `ln_${crypto.randomBytes(6).toString('hex')}`,
              libraryId: input.libraryId,
              bookId: op.bookId,
              borrowerName: op.borrowerName,
              now: op.timestamp
            });
            this.activityService?.record({
              libraryId: input.libraryId,
              actorUserId: input.userId,
              actionType: 'loan_created',
              category: 'loans',
              targetType: 'book',
              targetId: bookRow.id,
              targetLabel: bookRow.title,
              details: { count: 1, borrowerName: op.borrowerName, offlineSync: true },
              now: op.timestamp
            });
            results.push({ id: op.id, applied: true });
          }
        } else if (op.op === 'RETURN') {
          const bookRow = this.catalogRepo.findAccessibleBookById(op.bookId, input.libraryId);
          if (!bookRow) {
            results.push({ id: op.id, applied: false, reason: 'book_not_found' });
            continue;
          }
          const latest = this.loanRepo.findLatestLoanByBook(input.libraryId, op.bookId);
          if (latest && latest.updated_at > op.timestamp) {
            results.push({ id: op.id, applied: false, reason: 'stale_timestamp_lww' });
          } else {
            const activeLoan = this.loanRepo.findActiveLoanByBook(input.libraryId, op.bookId);
            const changed = this.loanRepo.markReturnedByBook(input.libraryId, op.bookId, op.timestamp);
            if (changed) {
              this.activityService?.record({
                libraryId: input.libraryId,
                actorUserId: input.userId,
                actionType: 'loan_returned',
                category: 'loans',
                targetType: 'book',
                targetId: bookRow.id,
                targetLabel: bookRow.title,
                details: {
                  count: 1,
                  ...(activeLoan?.borrower_name ? { borrowerName: activeLoan.borrower_name } : {}),
                  offlineSync: true
                },
                now: op.timestamp
              });
            }
            results.push({
              id: op.id,
              applied: changed,
              reason: changed ? undefined : 'no_active_loan'
            });
          }
        } else if (op.op === 'SET_READING') {
          if (!this.catalogRepo.findAccessibleBookById(op.bookId, input.libraryId)) {
            results.push({ id: op.id, applied: false, reason: 'book_not_found' });
            continue;
          }
          const res = this.readingRepo.upsertReadingState({
            userId: input.userId,
            bookId: op.bookId,
            status: op.status,
            rating: op.rating,
            notes: op.notes,
            timestamp: op.timestamp
          });
          results.push({
            id: op.id,
            applied: res.applied,
            reason: res.applied ? undefined : 'stale_timestamp_lww'
          });
        } else if (op.op === 'SET_SHELF') {
          if (!this.shelfRepo) {
            results.push({ id: op.id, applied: false, reason: 'shelf_service_unavailable' });
            continue;
          }
          if (!this.catalogRepo.findAccessibleBookById(op.bookId, input.libraryId)) {
            results.push({ id: op.id, applied: false, reason: 'book_not_found' });
            continue;
          }
          if (op.shelfId && !this.shelfRepo.findById(input.libraryId, op.shelfId)) {
            results.push({ id: op.id, applied: false, reason: 'shelf_not_found' });
            continue;
          }
          const res = this.shelfRepo.setBookShelfLww({
            libraryId: input.libraryId,
            bookId: op.bookId,
            shelfId: op.shelfId,
            timestamp: op.timestamp
          });
          results.push({
            id: op.id,
            applied: res.applied,
            reason: res.applied ? undefined : res.reason
          });
        } else if (op.op === 'OFFLINE_SCAN') {
          await this.ingestionService.resolveIsbns({
            rawIsbns: [op.isbn13],
            channel: 'barcode_simple',
            action: 'preview',
            userId: input.userId,
            libraryId: input.libraryId
          });
          results.push({ id: op.id, applied: true });
        }
      } catch {
        results.push({ id: op.id, applied: false, reason: 'op_failed' });
      }
    }

    return {
      serverTime: new Date().toISOString(),
      results
    };
  }

  /**
   * Étape 2 à la reconnexion : tire le delta serveur (ou snapshot complet si `since` absent).
   */
  pullDelta(input: { libraryId: string; userId: string; since?: string }): SyncPullPayload {
    return this.libraryService.buildSyncPullPayload(input.libraryId, input.userId, input.since);
  }
}
