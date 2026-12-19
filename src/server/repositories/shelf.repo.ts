// src/server/repositories/shelf.repo.ts
// Repository SQL pur pour les étagères hiérarchiques du Foyer (`shelves`, `libraries.shelf_level_labels_json`, `library_books.shelf_id`).

import type { DatabaseAdapter } from '../db/database.adapter';

export interface ShelfRow {
  id: string;
  library_id: string;
  parent_id: string | null;
  level: 1 | 2 | 3;
  name: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface ShelfCountRow {
  shelf_id: string;
  cnt: number;
}

export class ShelfRepository {
  private readonly db: DatabaseAdapter;

  constructor(db: DatabaseAdapter) {
    this.db = db;
  }

  getLevelLabelsJson(libraryId: string): string | null {
    const row = this.db.get<{ shelf_level_labels_json: string }>(
      'SELECT shelf_level_labels_json FROM libraries WHERE id = ? LIMIT 1',
      [libraryId]
    );
    return row?.shelf_level_labels_json ?? null;
  }

  updateLevelLabelsJson(libraryId: string, json: string, now: string): void {
    this.db.run(
      'UPDATE libraries SET shelf_level_labels_json = ?, updated_at = ? WHERE id = ?',
      [json, now, libraryId]
    );
  }

  listByLibrary(libraryId: string): ShelfRow[] {
    return this.db.all<ShelfRow>(
      `SELECT id, library_id, parent_id, level, name, sort_order, created_at, updated_at
       FROM shelves
       WHERE library_id = ?
       ORDER BY level ASC, sort_order ASC, lower(name) ASC`,
      [libraryId]
    );
  }

  findById(libraryId: string, shelfId: string): ShelfRow | null {
    return this.db.get<ShelfRow>(
      `SELECT id, library_id, parent_id, level, name, sort_order, created_at, updated_at
       FROM shelves
       WHERE library_id = ? AND id = ?
       LIMIT 1`,
      [libraryId, shelfId]
    );
  }

  findSiblingByName(libraryId: string, parentId: string | null, name: string, excludeId?: string): ShelfRow | null {
    if (excludeId) {
      return this.db.get<ShelfRow>(
        `SELECT id, library_id, parent_id, level, name, sort_order, created_at, updated_at
         FROM shelves
         WHERE library_id = ? AND COALESCE(parent_id, '') = COALESCE(?, '') AND lower(name) = lower(?) AND id <> ?
         LIMIT 1`,
        [libraryId, parentId, name, excludeId]
      );
    }
    return this.db.get<ShelfRow>(
      `SELECT id, library_id, parent_id, level, name, sort_order, created_at, updated_at
       FROM shelves
       WHERE library_id = ? AND COALESCE(parent_id, '') = COALESCE(?, '') AND lower(name) = lower(?)
       LIMIT 1`,
      [libraryId, parentId, name]
    );
  }

  getNextSortOrder(libraryId: string, parentId: string | null): number {
    const row = this.db.get<{ max_order: number | null }>(
      `SELECT MAX(sort_order) AS max_order
       FROM shelves
       WHERE library_id = ? AND COALESCE(parent_id, '') = COALESCE(?, '')`,
      [libraryId, parentId]
    );
    return (row?.max_order ?? -1) + 1;
  }

  insert(row: ShelfRow): void {
    this.db.run(
      `INSERT INTO shelves (id, library_id, parent_id, level, name, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.library_id,
        row.parent_id,
        row.level,
        row.name,
        row.sort_order,
        row.created_at,
        row.updated_at
      ]
    );
  }

  update(
    libraryId: string,
    shelfId: string,
    patch: { name?: string; parentId?: string | null; level?: 1 | 2 | 3; sortOrder?: number },
    now: string
  ): void {
    const fields: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.name !== undefined) {
      fields.push('name = ?');
      params.push(patch.name);
    }
    if (patch.parentId !== undefined) {
      fields.push('parent_id = ?');
      params.push(patch.parentId);
    }
    if (patch.level !== undefined) {
      fields.push('level = ?');
      params.push(patch.level);
    }
    if (patch.sortOrder !== undefined) {
      fields.push('sort_order = ?');
      params.push(patch.sortOrder);
    }
    fields.push('updated_at = ?');
    params.push(now);
    params.push(libraryId, shelfId);
    this.db.run(
      `UPDATE shelves SET ${fields.join(', ')} WHERE library_id = ? AND id = ?`,
      params
    );
  }

  deleteById(libraryId: string, shelfId: string): void {
    this.db.run('DELETE FROM shelves WHERE library_id = ? AND id = ?', [libraryId, shelfId]);
  }

  deleteByIds(libraryId: string, shelfIds: string[]): void {
    if (shelfIds.length === 0) return;
    const placeholders = shelfIds.map(() => '?').join(', ');
    this.db.run(
      `DELETE FROM shelves WHERE library_id = ? AND id IN (${placeholders})`,
      [libraryId, ...shelfIds]
    );
  }

  countOwnedBooksByShelf(libraryId: string): Map<string, number> {
    const rows = this.db.all<ShelfCountRow>(
      `SELECT shelf_id, COUNT(*) AS cnt
       FROM library_books
       WHERE library_id = ? AND status = 'owned' AND deleted_at IS NULL AND shelf_id IS NOT NULL
       GROUP BY shelf_id`,
      [libraryId]
    );
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.shelf_id, r.cnt);
    }
    return map;
  }

  countUnassignedOwnedBooks(libraryId: string): number {
    const row = this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt
       FROM library_books
       WHERE library_id = ? AND status = 'owned' AND deleted_at IS NULL AND shelf_id IS NULL`,
      [libraryId]
    );
    return row?.cnt ?? 0;
  }

  clearShelfForBooksInShelves(libraryId: string, shelfIds: string[], now: string): number {
    if (shelfIds.length === 0) return 0;
    const placeholders = shelfIds.map(() => '?').join(', ');
    const res = this.db.run(
      `UPDATE library_books
       SET shelf_id = NULL, shelf_updated_at = ?, updated_at = ?
       WHERE library_id = ? AND shelf_id IN (${placeholders})`,
      [now, now, libraryId, ...shelfIds]
    );
    return res.changes;
  }

  moveBooksToShelf(libraryId: string, sourceShelfIds: string[], targetShelfId: string, now: string): number {
    if (sourceShelfIds.length === 0) return 0;
    const placeholders = sourceShelfIds.map(() => '?').join(', ');
    const res = this.db.run(
      `UPDATE library_books
       SET shelf_id = ?, shelf_updated_at = ?, updated_at = ?
       WHERE library_id = ? AND shelf_id IN (${placeholders})`,
      [targetShelfId, now, now, libraryId, ...sourceShelfIds]
    );
    return res.changes;
  }

  /**
   * Assigne un emplacement à un livre actif du foyer (LWW via `shelf_updated_at`).
   */
  setBookShelfLww(params: {
    libraryId: string;
    bookId: string;
    shelfId: string | null;
    timestamp: string;
  }): { applied: boolean; reason?: string } {
    const row = this.db.get<{ shelf_updated_at: string | null; deleted_at: string | null }>(
      `SELECT shelf_updated_at, deleted_at FROM library_books WHERE library_id = ? AND book_id = ? LIMIT 1`,
      [params.libraryId, params.bookId]
    );
    if (!row || row.deleted_at) {
      return { applied: false, reason: 'not_in_library' };
    }
    if (row.shelf_updated_at && row.shelf_updated_at > params.timestamp) {
      return { applied: false, reason: 'stale_timestamp' };
    }
    this.db.run(
      `UPDATE library_books
       SET shelf_id = ?, shelf_updated_at = ?, updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
       WHERE library_id = ? AND book_id = ?`,
      [params.shelfId, params.timestamp, params.timestamp, params.timestamp, params.libraryId, params.bookId]
    );
    return { applied: true };
  }

  assignShelfToBooks(libraryId: string, bookIds: string[], shelfId: string | null, now: string): number {
    if (bookIds.length === 0) return 0;
    const placeholders = bookIds.map(() => '?').join(', ');
    const res = this.db.run(
      `UPDATE library_books
       SET shelf_id = ?, shelf_updated_at = ?, updated_at = ?
       WHERE library_id = ? AND deleted_at IS NULL AND status <> 'none' AND book_id IN (${placeholders})`,
      [shelfId, now, now, libraryId, ...bookIds]
    );
    return res.changes;
  }
}
