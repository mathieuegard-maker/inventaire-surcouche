// src/server/services/shelf.service.ts
// Service métier Étagères du Foyer (1 à 3 niveaux configurables, strictly privé au foyer).

import crypto from 'node:crypto';
import {
  buildShelfMap,
  DEFAULT_SHELF_LEVEL_LABELS,
  getShelfSubtreeIds,
  normalizeShelfLevelLabels,
  parseShelfLevelLabelsJson
} from '../../shared/bibliographic/shelf-tree.util';
import type { LibraryShelvesPayload, ShelfItem, ShelfLevelLabels } from '../../shared/types/domain.types';
import type { DatabaseAdapter } from '../db/database.adapter';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { ShelfRepository, ShelfRow } from '../repositories/shelf.repo';
import type { HouseholdActivityService } from './household-activity.service';
import { AppError } from '../middleware/error.middleware';
import { parseOverrides } from '../utils/server-helpers.util';

function mapShelfRowToItem(row: ShelfRow, counts?: ReadonlyMap<string, number>): ShelfItem {
  return {
    id: row.id,
    parentId: row.parent_id,
    level: row.level,
    name: row.name,
    sortOrder: row.sort_order,
    directBooksCount: counts?.get(row.id) ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class ShelfService {
  private readonly db: DatabaseAdapter;
  private readonly shelfRepo: ShelfRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly catalogRepo: CatalogRepository;
  private readonly activityService?: HouseholdActivityService;

  constructor(deps: {
    db: DatabaseAdapter;
    shelfRepo: ShelfRepository;
    libraryRepo: LibraryRepository;
    catalogRepo: CatalogRepository;
    activityService?: HouseholdActivityService;
  }) {
    this.db = deps.db;
    this.shelfRepo = deps.shelfRepo;
    this.libraryRepo = deps.libraryRepo;
    this.catalogRepo = deps.catalogRepo;
    this.activityService = deps.activityService;
  }

  getLevelLabels(libraryId: string): ShelfLevelLabels {
    const raw = this.shelfRepo.getLevelLabelsJson(libraryId);
    if (!raw) return [...DEFAULT_SHELF_LEVEL_LABELS];
    return parseShelfLevelLabelsJson(raw);
  }

  getLibraryShelvesPayload(libraryId: string): LibraryShelvesPayload {
    const levelLabels = this.getLevelLabels(libraryId);
    const rows = this.shelfRepo.listByLibrary(libraryId);
    const counts = this.shelfRepo.countOwnedBooksByShelf(libraryId);
    const unassignedBooksCount = this.shelfRepo.countUnassignedOwnedBooks(libraryId);
    return {
      levelLabels,
      shelves: rows.map((r) => mapShelfRowToItem(r, counts)),
      unassignedBooksCount
    };
  }

  updateConfig(input: {
    libraryId: string;
    userId: string;
    levelLabels: string[];
    overflowMode?: 'reject' | 'promote' | 'clear';
  }): LibraryShelvesPayload {
    const labels = normalizeShelfLevelLabels(input.levelLabels);
    if (labels.length < 1 || labels.length > 3) {
      throw new AppError(400, 'INVALID_SHELF_LEVELS', 'Configurez entre 1 et 3 niveaux d’étagères.');
    }
    const maxLevel = labels.length as 1 | 2 | 3;
    const mode = input.overflowMode ?? 'reject';
    const now = new Date().toISOString();

    const rows = this.shelfRepo.listByLibrary(input.libraryId);
    const tooDeep = rows.filter((r) => r.level > maxLevel);

    if (tooDeep.length > 0 && mode === 'reject') {
      throw new AppError(
        409,
        'SHELF_LEVELS_OVERFLOW',
        `${tooDeep.length} emplacement(s) dépassent ${maxLevel} niveau(x). Choisissez de remonter ou retirer leur affectation.`
      );
    }

    this.db.transaction(() => {
      if (tooDeep.length > 0) {
        const byId = new Map(rows.map((r) => [r.id, r]));
        if (mode === 'promote') {
          for (const node of tooDeep) {
            let ancestor: ShelfRow | undefined = node.parent_id ? byId.get(node.parent_id) : undefined;
            while (ancestor && ancestor.level > maxLevel) {
              ancestor = ancestor.parent_id ? byId.get(ancestor.parent_id) : undefined;
            }
            if (ancestor) {
              this.shelfRepo.moveBooksToShelf(input.libraryId, [node.id], ancestor.id, now);
            } else {
              this.shelfRepo.clearShelfForBooksInShelves(input.libraryId, [node.id], now);
            }
          }
        } else {
          this.shelfRepo.clearShelfForBooksInShelves(
            input.libraryId,
            tooDeep.map((n) => n.id),
            now
          );
        }
        // Supprime du niveau le plus profond vers le moins profond
        const orderedDeep = [...tooDeep].sort((a, b) => b.level - a.level);
        this.shelfRepo.deleteByIds(
          input.libraryId,
          orderedDeep.map((n) => n.id)
        );
      }

      this.shelfRepo.updateLevelLabelsJson(input.libraryId, JSON.stringify(labels), now);
    });

    this.activityService?.record({
      libraryId: input.libraryId,
      actorUserId: input.userId,
      actionType: 'shelves_config_updated',
      category: 'household',
      targetType: 'library',
      targetId: input.libraryId,
      targetLabel: labels.join(' › '),
      details: { levelLabels: labels },
      now
    });

    return this.getLibraryShelvesPayload(input.libraryId);
  }

  createShelf(input: {
    libraryId: string;
    name: string;
    parentId?: string | null;
  }): ShelfItem {
    const cleanName = input.name.trim();
    if (!cleanName) {
      throw new AppError(400, 'INVALID_SHELF_NAME', 'Le nom de l’emplacement est requis.');
    }

    const levelLabels = this.getLevelLabels(input.libraryId);
    const parentId = input.parentId?.trim() || null;
    let level: 1 | 2 | 3 = 1;

    if (parentId) {
      const parent = this.shelfRepo.findById(input.libraryId, parentId);
      if (!parent) {
        throw new AppError(404, 'SHELF_PARENT_NOT_FOUND', 'Emplacement parent introuvable.');
      }
      if (parent.level >= levelLabels.length) {
        throw new AppError(
          400,
          'SHELF_MAX_DEPTH_REACHED',
          `Profondeur maximale atteinte (${levelLabels.length} niveau(x)).`
        );
      }
      level = (parent.level + 1) as 1 | 2 | 3;
    }

    const dup = this.shelfRepo.findSiblingByName(input.libraryId, parentId, cleanName);
    if (dup) {
      throw new AppError(409, 'SHELF_DUPLICATE_NAME', `« ${cleanName} » existe déjà à cet emplacement.`);
    }

    const now = new Date().toISOString();
    const row: ShelfRow = {
      id: `shf_${crypto.randomUUID()}`,
      library_id: input.libraryId,
      parent_id: parentId,
      level,
      name: cleanName,
      sort_order: this.shelfRepo.getNextSortOrder(input.libraryId, parentId),
      created_at: now,
      updated_at: now
    };
    this.shelfRepo.insert(row);
    return mapShelfRowToItem(row);
  }

  updateShelf(input: {
    libraryId: string;
    shelfId: string;
    name?: string;
    parentId?: string | null;
    sortOrder?: number;
  }): LibraryShelvesPayload {
    const existing = this.shelfRepo.findById(input.libraryId, input.shelfId);
    if (!existing) {
      throw new AppError(404, 'SHELF_NOT_FOUND', 'Emplacement introuvable.');
    }

    const allRows = this.shelfRepo.listByLibrary(input.libraryId);
    const items = allRows.map((r) => mapShelfRowToItem(r));
    const levelLabels = this.getLevelLabels(input.libraryId);
    const nextParentId = input.parentId !== undefined ? (input.parentId?.trim() || null) : existing.parent_id;
    const nextName = input.name !== undefined ? input.name.trim() : existing.name;

    if (!nextName) {
      throw new AppError(400, 'INVALID_SHELF_NAME', 'Le nom de l’emplacement est requis.');
    }

    const parentChanged = nextParentId !== existing.parent_id;
    let nextLevel: 1 | 2 | 3 = existing.level;
    const subtreeIds = getShelfSubtreeIds(existing.id, items);

    if (parentChanged) {
      if (nextParentId && subtreeIds.has(nextParentId)) {
        throw new AppError(400, 'SHELF_CYCLE', 'Impossible de déplacer un emplacement dans lui-même.');
      }
      if (nextParentId) {
        const nextParent = this.shelfRepo.findById(input.libraryId, nextParentId);
        if (!nextParent) {
          throw new AppError(404, 'SHELF_PARENT_NOT_FOUND', 'Emplacement parent introuvable.');
        }
        nextLevel = (nextParent.level + 1) as 1 | 2 | 3;
      } else {
        nextLevel = 1;
      }

      const delta = nextLevel - existing.level;
      let maxNewLevel: number = nextLevel;
      for (const r of allRows) {
        if (r.id !== existing.id && subtreeIds.has(r.id)) {
          maxNewLevel = Math.max(maxNewLevel, r.level + delta);
        }
      }
      if (maxNewLevel > levelLabels.length) {
        throw new AppError(
          400,
          'SHELF_MAX_DEPTH_REACHED',
          `Ce déplacement dépasserait la profondeur maximale (${levelLabels.length} niveau(x)).`
        );
      }
    }

    const dup = this.shelfRepo.findSiblingByName(input.libraryId, nextParentId, nextName, existing.id);
    if (dup) {
      throw new AppError(409, 'SHELF_DUPLICATE_NAME', `« ${nextName} » existe déjà à cet emplacement.`);
    }

    const now = new Date().toISOString();
    this.db.transaction(() => {
      const delta = nextLevel - existing.level;
      this.shelfRepo.update(
        input.libraryId,
        existing.id,
        {
          name: input.name !== undefined ? nextName : undefined,
          parentId: parentChanged ? nextParentId : undefined,
          level: parentChanged ? nextLevel : undefined,
          sortOrder: input.sortOrder
        },
        now
      );
      if (parentChanged && delta !== 0) {
        for (const r of allRows) {
          if (r.id !== existing.id && subtreeIds.has(r.id)) {
            this.shelfRepo.update(
              input.libraryId,
              r.id,
              { level: (r.level + delta) as 1 | 2 | 3 },
              now
            );
          }
        }
      }
    });

    return this.getLibraryShelvesPayload(input.libraryId);
  }

  deleteShelf(input: {
    libraryId: string;
    shelfId: string;
    mode: 'clear' | 'move';
    targetShelfId?: string | null;
  }): LibraryShelvesPayload {
    const existing = this.shelfRepo.findById(input.libraryId, input.shelfId);
    if (!existing) {
      throw new AppError(404, 'SHELF_NOT_FOUND', 'Emplacement introuvable.');
    }

    const allRows = this.shelfRepo.listByLibrary(input.libraryId);
    const items = allRows.map((r) => mapShelfRowToItem(r));
    const subtreeIds = Array.from(getShelfSubtreeIds(existing.id, items));
    const now = new Date().toISOString();

    if (input.mode === 'move') {
      const targetId = input.targetShelfId?.trim();
      if (!targetId) {
        throw new AppError(400, 'SHELF_TARGET_REQUIRED', 'Choisissez un emplacement de destination.');
      }
      if (subtreeIds.includes(targetId)) {
        throw new AppError(400, 'SHELF_TARGET_INVALID', 'La destination ne peut pas être dans l’emplacement supprimé.');
      }
      const target = this.shelfRepo.findById(input.libraryId, targetId);
      if (!target) {
        throw new AppError(404, 'SHELF_TARGET_NOT_FOUND', 'Emplacement de destination introuvable.');
      }
      this.db.transaction(() => {
        this.shelfRepo.moveBooksToShelf(input.libraryId, subtreeIds, targetId, now);
        this.shelfRepo.deleteById(input.libraryId, existing.id);
      });
    } else {
      this.db.transaction(() => {
        this.shelfRepo.clearShelfForBooksInShelves(input.libraryId, subtreeIds, now);
        this.shelfRepo.deleteById(input.libraryId, existing.id);
      });
    }

    return this.getLibraryShelvesPayload(input.libraryId);
  }

  reorderShelves(input: {
    libraryId: string;
    parentId?: string | null;
    orderedIds: string[];
  }): LibraryShelvesPayload {
    const parentId = input.parentId?.trim() || null;
    const now = new Date().toISOString();
    const allRows = this.shelfRepo.listByLibrary(input.libraryId);
    const siblings = new Set(
      allRows.filter((r) => (r.parent_id ?? null) === parentId).map((r) => r.id)
    );

    this.db.transaction(() => {
      let idx = 0;
      for (const id of input.orderedIds) {
        if (!siblings.has(id)) continue;
        this.shelfRepo.update(input.libraryId, id, { sortOrder: idx++ }, now);
      }
    });

    return this.getLibraryShelvesPayload(input.libraryId);
  }

  assignBatchShelf(input: {
    libraryId: string;
    userId: string;
    bookIds?: string[];
    seriesIds?: string[];
    shelfId: string | null;
    now?: string;
  }): { updatedCount: number; updatedBookIds: string[] } {
    const now = input.now ?? new Date().toISOString();
    const shelfId = input.shelfId?.trim() || null;

    let shelfLabel: string | null = null;
    if (shelfId) {
      const target = this.shelfRepo.findById(input.libraryId, shelfId);
      if (!target) {
        throw new AppError(404, 'SHELF_NOT_FOUND', 'Emplacement introuvable.');
      }
      const all = this.shelfRepo.listByLibrary(input.libraryId).map((r) => mapShelfRowToItem(r));
      const shelfMap = buildShelfMap(all);
      const parts: string[] = [];
      let cur = shelfMap.get(target.id) ?? null;
      while (cur) {
        parts.unshift(cur.name);
        cur = cur.parentId ? (shelfMap.get(cur.parentId) ?? null) : null;
      }
      shelfLabel = parts.join(' › ');
    }

    const targetBookIds = new Set<string>(input.bookIds ?? []);
    const targetSeriesSet = new Set<string>((input.seriesIds ?? []).map((s) => s.trim()).filter(Boolean));

    if (targetSeriesSet.size > 0) {
      const allLibRows = this.libraryRepo.listLibraryBooks(input.libraryId);
      const ownedBookIds = new Set(
        allLibRows.filter((lr) => lr.status === 'owned' && !lr.deleted_at).map((lr) => lr.book_id)
      );

      for (const sid of targetSeriesSet) {
        const seriesBooks = this.catalogRepo.listBooksBySeriesId(sid, input.libraryId);
        for (const b of seriesBooks) {
          if (!ownedBookIds.has(b.id)) continue;
          const libRow = this.libraryRepo.findLibraryBook(input.libraryId, b.id);
          const ov = parseOverrides(libRow?.overrides_json);
          if (ov.oneShotForced) continue;
          if (ov.hiddenSeriesIds?.includes(sid)) continue;
          if (ov.seriesId !== undefined && ov.seriesId !== sid) continue;
          targetBookIds.add(b.id);
        }
      }
      for (const lr of allLibRows) {
        if (lr.status !== 'owned' || lr.deleted_at) continue;
        const ov = parseOverrides(lr.overrides_json);
        if (ov.oneShotForced) continue;
        if (ov.seriesId && targetSeriesSet.has(ov.seriesId)) {
          targetBookIds.add(lr.book_id);
        }
      }
    }

    const bookIdList = Array.from(targetBookIds);
    if (bookIdList.length === 0) {
      return { updatedCount: 0, updatedBookIds: [] };
    }

    const updatedCount = this.shelfRepo.assignShelfToBooks(input.libraryId, bookIdList, shelfId, now);

    if (updatedCount > 0) {
      this.activityService?.record({
        libraryId: input.libraryId,
        actorUserId: input.userId,
        actionType: 'books_batch_shelf',
        category: 'books',
        targetType: updatedCount === 1 ? 'book' : 'batch',
        targetId: shelfId,
        targetLabel: shelfLabel,
        details: {
          count: updatedCount,
          shelfLabel
        },
        now
      });
    }

    return { updatedCount, updatedBookIds: bookIdList };
  }
}
