// src/server/services/reading.service.ts
// Service métier Lecture / Note / Notes personnelles (strictement isolé par user_id).

import type { ReadingStatus, UserReadingStateView } from '../../shared/types/domain.types';
import { AppError } from '../middleware/error.middleware';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { ReadingRepository } from '../repositories/reading.repo';

export class ReadingService {
  private readonly readingRepo: ReadingRepository;
  private readonly catalogRepo?: CatalogRepository;

  constructor(deps: { readingRepo: ReadingRepository; catalogRepo?: CatalogRepository }) {
    this.readingRepo = deps.readingRepo;
    this.catalogRepo = deps.catalogRepo;
  }

  getReadingState(userId: string, bookId: string): UserReadingStateView | null {
    const row = this.readingRepo.findByUserAndBook(userId, bookId);
    if (!row) return null;
    return {
      status: row.status,
      rating: row.rating,
      notes: row.notes,
      updatedAt: row.updated_at
    };
  }

  saveReadingState(input: {
    userId: string;
    libraryId?: string;
    isAdmin?: boolean;
    bookId: string;
    status: ReadingStatus;
    rating: number;
    notes: string;
    now?: string;
  }): UserReadingStateView {
    if (this.catalogRepo && input.libraryId) {
      const bookRow = this.catalogRepo.findAccessibleBookById(input.bookId, input.libraryId, input.isAdmin);
      if (!bookRow) {
        throw new AppError(404, 'BOOK_NOT_FOUND', 'Ouvrage introuvable.');
      }
    }
    const timestamp = input.now ?? new Date().toISOString();
    const { row } = this.readingRepo.upsertReadingState({
      userId: input.userId,
      bookId: input.bookId,
      status: input.status,
      rating: input.rating,
      notes: input.notes,
      timestamp
    });
    return {
      status: row.status,
      rating: row.rating,
      notes: row.notes,
      updatedAt: row.updated_at
    };
  }
}
