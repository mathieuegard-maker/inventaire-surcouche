// src/server/services/loan.service.ts
// Service métier Prêts & Contacts Emprunteurs (Espace Foyer + Amis suivis).

import type { ActiveLoanView } from '../../shared/types/domain.types';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { LoanRepository, LoanRow } from '../repositories/loan.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import { buildActivityItems, type HouseholdActivityService } from './household-activity.service';
import { normalizeTextKey } from '../../shared/bibliographic/text-normalize.util';
import { generateId } from '../utils/server-helpers.util';

export interface LoanContactSuggestion {
  name: string;
  isFriend: boolean;
  lastUsedAt: string | null;
}

export function mapLoanRowToView(row: LoanRow): ActiveLoanView {
  return {
    id: row.id,
    bookId: row.book_id,
    borrowerName: row.borrower_name,
    loanedAt: row.loaned_at,
    notes: row.notes
  };
}

export class LoanService {
  private readonly loanRepo: LoanRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly catalogRepo?: CatalogRepository;
  private readonly activityService?: HouseholdActivityService;

  constructor(deps: {
    loanRepo: LoanRepository;
    libraryRepo: LibraryRepository;
    catalogRepo?: CatalogRepository;
    activityService?: HouseholdActivityService;
  }) {
    this.loanRepo = deps.loanRepo;
    this.libraryRepo = deps.libraryRepo;
    this.catalogRepo = deps.catalogRepo;
    this.activityService = deps.activityService;
  }

  listLoansAndContacts(libraryId: string, userId: string): {
    loans: ActiveLoanView[];
    contacts: LoanContactSuggestion[];
  } {
    const activeRows = this.loanRepo.listActiveLoans(libraryId);
    const historicalContacts = this.loanRepo.listContacts(libraryId);
    const friends = this.libraryRepo.listFriendContactsForUser(userId);

    const byKey = new Map<string, LoanContactSuggestion>();

    for (const f of friends) {
      const key = normalizeTextKey(f.name);
      if (!key) continue;
      byKey.set(key, { name: f.name, isFriend: true, lastUsedAt: null });
    }

    for (const c of historicalContacts) {
      const key = normalizeTextKey(c.name);
      if (!key) continue;
      const existing = byKey.get(key);
      if (existing) {
        existing.lastUsedAt = c.last_used_at;
      } else {
        byKey.set(key, { name: c.name, isFriend: false, lastUsedAt: c.last_used_at });
      }
    }

    const contacts = Array.from(byKey.values()).sort((a, b) => {
      if (a.lastUsedAt && b.lastUsedAt) return b.lastUsedAt.localeCompare(a.lastUsedAt);
      if (a.lastUsedAt) return -1;
      if (b.lastUsedAt) return 1;
      return a.name.localeCompare(b.name, 'fr');
    });

    return {
      loans: activeRows.map(mapLoanRowToView),
      contacts
    };
  }

  lendBooks(input: {
    libraryId: string;
    userId?: string;
    bookIds: string[];
    borrowerName: string;
    notes?: string;
    now?: string;
  }): { loans: ActiveLoanView[] } {
    const now = input.now ?? new Date().toISOString();
    const created: ActiveLoanView[] = [];
    const lentItems: Array<{ id: string; title: string; kind: 'book' }> = [];

    for (const bookId of input.bookIds) {
      const bookRow = this.catalogRepo?.findAccessibleBookById(bookId, input.libraryId);
      if (this.catalogRepo && !bookRow) {
        continue;
      }
      if (bookRow?.title && lentItems.length < 16) {
        lentItems.push({ id: bookId, title: bookRow.title, kind: 'book' });
      }
      const row = this.loanRepo.createLoan({
        id: generateId('ln'),
        libraryId: input.libraryId,
        bookId,
        borrowerName: input.borrowerName,
        notes: input.notes ?? null,
        now
      });
      created.push(mapLoanRowToView(row));
    }

    if (created.length > 0) {
      const items = buildActivityItems(lentItems);
      this.activityService?.record({
        libraryId: input.libraryId,
        actorUserId: input.userId ?? null,
        actionType: 'loan_created',
        category: 'loans',
        targetType: created.length === 1 ? 'book' : 'batch',
        targetId: created.length === 1 ? created[0].bookId : null,
        targetLabel: items[0]?.title ?? null,
        details: {
          count: created.length,
          borrowerName: input.borrowerName,
          ...(created.length > 1 ? { items } : {})
        },
        now
      });
    }

    return { loans: created };
  }

  returnBooks(input: { libraryId: string; userId?: string; bookIds: string[]; now?: string }): { returnedBookIds: string[] } {
    const now = input.now ?? new Date().toISOString();
    const returnedBookIds: string[] = [];
    const returnedItems: Array<{ id: string; title: string; kind: 'book' }> = [];
    const borrowerNames = new Set<string>();

    for (const bookId of input.bookIds) {
      const activeLoan = this.loanRepo.findActiveLoanByBook(input.libraryId, bookId);
      if (this.loanRepo.markReturnedByBook(input.libraryId, bookId, now)) {
        returnedBookIds.push(bookId);
        if (activeLoan?.borrower_name) {
          borrowerNames.add(activeLoan.borrower_name);
        }
        if (returnedItems.length < 16) {
          const title = this.catalogRepo?.findAccessibleBookById(bookId, input.libraryId)?.title;
          if (title) returnedItems.push({ id: bookId, title, kind: 'book' });
        }
      }
    }

    if (returnedBookIds.length > 0) {
      const borrowerName = borrowerNames.size === 1 ? Array.from(borrowerNames)[0] : null;
      const items = buildActivityItems(returnedItems);
      this.activityService?.record({
        libraryId: input.libraryId,
        actorUserId: input.userId ?? null,
        actionType: 'loan_returned',
        category: 'loans',
        targetType: returnedBookIds.length === 1 ? 'book' : 'batch',
        targetId: returnedBookIds.length === 1 ? returnedBookIds[0] : null,
        targetLabel: items[0]?.title ?? null,
        details: {
          count: returnedBookIds.length,
          ...(borrowerName ? { borrowerName } : {}),
          ...(returnedBookIds.length > 1 ? { items } : {})
        },
        now
      });
    }

    return { returnedBookIds };
  }
}
