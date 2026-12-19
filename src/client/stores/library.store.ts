// src/client/stores/library.store.ts
// Store Pinia central de la bibliothèque (Collection, Wishlist, Prêts, Séries, Sync offline PUSH->PULL & mémoire d'état des vues).

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { apiRequest } from '../api/client';
import { clearAllLocalCache, localDb, type CachedLoanContact, type PendingOfflineScan } from '../cache/indexeddb';
import { enqueueOutboxOp, runSyncCycle, SHELF_LEVEL_LABELS_META_KEY } from '../cache/sync-engine';
import { annotateIntegralCoverage } from '../../shared/bibliographic/integral.util';
import { sanitizeSecondaryGenres } from '../../shared/bibliographic/category-classifier';
import { createEmptyListFilters, type CompositeListFilters } from '../../shared/bibliographic/list-filter.util';
import {
  buildShelfMap,
  buildShelfTree,
  DEFAULT_SHELF_LEVEL_LABELS,
  formatShelfPath,
  parseShelfLevelLabelsJson
} from '../../shared/bibliographic/shelf-tree.util';
import type {
  AcquisitionChannel,
  ActiveLoanView,
  ApplySeriesEditionCoversResponse,
  BookMainCategory,
  BookView,
  CoverCandidateItem,
  LibraryBookOverrides,
  LibraryShelvesPayload,
  ManualBookMatchSuggestionView,
  OwnershipStatus,
  ReadingStatus,
  SeriesCoverPropagationScope,
  SeriesEditionCoverPreviewResponse,
  SeriesEditionTargetInput,
  SeriesView,
  ShelfItem,
  ShelfLevelLabels,
  UserReadingStateView
} from '../../shared/types/domain.types';
import { useAuthStore } from './auth.store';

export interface BookSeriesContext {
  seriesId: string;
  seriesName: string;
  totalVolumes: number;
  ownedCount: number;
  prevBookId: string | null;
  nextBookId: string | null;
}

export interface BookDetailResponse {
  book: BookView;
  seriesContext: BookSeriesContext | null;
}

export type { CoverCandidateItem };

export interface CollectionViewMemory {
  tab: 'books' | 'series' | 'oneshots' | 'shelves';
  filters: CompositeListFilters;
  sortBy: 'date' | 'alpha' | 'author';
  page: number;
  pageSize: number;
  scrollY: number;
  selectedBookIds: string[];
  selectedSeriesIds: string[];
}

export interface WishlistViewMemory {
  filters: CompositeListFilters;
  sortBy: 'date' | 'alpha' | 'author';
  page: number;
  pageSize: number;
  scrollY: number;
  selectedBookIds: string[];
}

export interface LoansViewMemory {
  mode: 'borrower' | 'chrono';
  filters: CompositeListFilters;
  page: number;
  pageSize: number;
  scrollY: number;
  selectedBookIds: string[];
}

function makeOpId(): string {
  return `op_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Supprime les Proxies réactifs Vue 3 avant toute écriture IndexedDB (évite `DataCloneError`).
 */
export function toPlainClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export const useLibraryStore = defineStore('library', () => {
  const books = ref<BookView[]>([]);
  const series = ref<SeriesView[]>([]);
  const loans = ref<ActiveLoanView[]>([]);
  const contacts = ref<CachedLoanContact[]>([]);
  const shelves = ref<ShelfItem[]>([]);
  const shelfLevelLabels = ref<ShelfLevelLabels>([...DEFAULT_SHELF_LEVEL_LABELS]);
  const pendingOfflineScans = ref<PendingOfflineScan[]>([]);
  const outboxCount = ref(0);
  const lastSyncAt = ref<string | null>(null);
  const isSyncing = ref(false);
  const isHydrated = ref(false);
  const manualMatches = ref<ManualBookMatchSuggestionView[]>([]);
  const manualMatchModalOpen = ref(false);
  const manualMatchAutoPrompted = ref(false);

  // Contexte de navigation ordonné des livres (Collection, Wishlist, Prêts, Série, Auteur, Rafale) pour les flèches ‹ / ›
  const navBookIds = ref<string[]>([]);

  function setNavigationList(bookIds: string[]): void {
    navBookIds.value = [...bookIds];
  }

  function clearNavigationList(): void {
    navBookIds.value = [];
  }

  // Mémoire d'état par vue (filtres composites, tris, pagination 20/50/100, scroll, sélections multiples)
  const collectionState = ref<CollectionViewMemory>({
    tab: 'books',
    filters: createEmptyListFilters(),
    sortBy: 'date',
    page: 1,
    pageSize: 20,
    scrollY: 0,
    selectedBookIds: [],
    selectedSeriesIds: []
  });

  const wishlistState = ref<WishlistViewMemory>({
    filters: createEmptyListFilters(),
    sortBy: 'alpha',
    page: 1,
    pageSize: 20,
    scrollY: 0,
    selectedBookIds: []
  });

  const loansState = ref<LoansViewMemory>({
    mode: 'borrower',
    filters: createEmptyListFilters(),
    page: 1,
    pageSize: 20,
    scrollY: 0,
    selectedBookIds: []
  });

  const releasesSelectedBookIds = ref<string[]>([]);
  const seriesSelectedBookIds = ref<Record<string, string[]>>({});
  const authorSelectedBookIds = ref<Record<string, string[]>>({});

  // Getters dérivés
  const ownedBooks = computed(() => books.value.filter((b) => b.ownershipStatus === 'owned'));
  const wishedBooks = computed(() => books.value.filter((b) => b.ownershipStatus === 'wish'));
  const lentBooks = computed(() => books.value.filter((b) => Boolean(b.activeLoan)));
  const oneshotOwnedBooks = computed(() =>
    ownedBooks.value.filter((b) => !b.seriesId)
  );
  const recentOwnedBooks = computed(() =>
    [...ownedBooks.value]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 5)
  );

  async function hydrateFromLocalCache(): Promise<void> {
    const [
      cachedBooks,
      cachedSeries,
      cachedLoans,
      cachedContacts,
      cachedShelves,
      cachedShelfLabels,
      cachedScans,
      pendingOpsCount,
      metaSync
    ] = await Promise.all([
      localDb.mirror_books.toArray(),
      localDb.mirror_series.toArray(),
      localDb.mirror_loans.toArray(),
      localDb.mirror_contacts.toArray(),
      localDb.mirror_shelves.toArray(),
      localDb.meta.get(SHELF_LEVEL_LABELS_META_KEY),
      localDb.pending_offline_scans.orderBy('scannedAt').reverse().toArray(),
      localDb.outbox.count(),
      localDb.meta.get('last_sync_at')
    ]);

    const sanitizedBooks = cachedBooks.map((b) => ({
      ...b,
      genres: sanitizeSecondaryGenres(b.genres ?? [], b.mainCategory)
    }));
    books.value = annotateIntegralCoverage(sanitizedBooks, sanitizedBooks);
    series.value = cachedSeries;
    loans.value = cachedLoans;
    contacts.value = cachedContacts;
    shelves.value = cachedShelves;
    shelfLevelLabels.value = parseShelfLevelLabelsJson(cachedShelfLabels?.value);
    pendingOfflineScans.value = cachedScans;
    outboxCount.value = pendingOpsCount;
    lastSyncAt.value = metaSync?.value ?? null;
    isHydrated.value = true;
  }

  const shelfMap = computed(() => buildShelfMap(shelves.value));
  const shelfDirectCounts = computed(() => {
    const counts = new Map<string, number>();
    for (const b of books.value) {
      if (b.ownershipStatus !== 'owned' || !b.shelfId) continue;
      counts.set(b.shelfId, (counts.get(b.shelfId) ?? 0) + 1);
    }
    return counts;
  });
  const shelfTree = computed(() => buildShelfTree(shelves.value, shelfDirectCounts.value));
  const unassignedOwnedBooksCount = computed(
    () => books.value.filter((b) => b.ownershipStatus === 'owned' && !b.shelfId).length
  );

  function getShelfPath(shelfId: string | null | undefined): string {
    return formatShelfPath(shelfId, shelfMap.value);
  }

  async function persistShelvesPayload(payload: LibraryShelvesPayload): Promise<void> {
    const plainShelves = toPlainClone(payload.shelves);
    const plainLabels = toPlainClone(payload.levelLabels);
    shelves.value = plainShelves;
    shelfLevelLabels.value = plainLabels;
    await localDb.transaction('rw', [localDb.mirror_shelves, localDb.meta], async () => {
      await localDb.mirror_shelves.clear();
      if (plainShelves.length > 0) {
        await localDb.mirror_shelves.bulkPut(plainShelves);
      }
      await localDb.meta.put({
        key: SHELF_LEVEL_LABELS_META_KEY,
        value: JSON.stringify(plainLabels)
      });
    });
  }

  async function refreshShelves(): Promise<LibraryShelvesPayload> {
    const res = await apiRequest<{ ok: true } & LibraryShelvesPayload>('/api/library/shelves');
    const payload: LibraryShelvesPayload = {
      levelLabels: res.levelLabels,
      shelves: res.shelves,
      unassignedBooksCount: res.unassignedBooksCount
    };
    await persistShelvesPayload(payload);
    return payload;
  }

  async function updateShelfConfig(
    levelLabels: string[],
    overflowMode: 'reject' | 'promote' | 'clear' = 'reject'
  ): Promise<LibraryShelvesPayload> {
    const res = await apiRequest<{ ok: true } & LibraryShelvesPayload>('/api/library/shelves/config', {
      method: 'PUT',
      body: { levelLabels, overflowMode }
    });
    const payload: LibraryShelvesPayload = {
      levelLabels: res.levelLabels,
      shelves: res.shelves,
      unassignedBooksCount: res.unassignedBooksCount
    };
    await persistShelvesPayload(payload);
    await syncNow({ forceFullPull: true });
    return payload;
  }

  async function createShelf(name: string, parentId?: string | null): Promise<ShelfItem> {
    const res = await apiRequest<{ ok: true; shelf: ShelfItem } & LibraryShelvesPayload>('/api/library/shelves', {
      method: 'POST',
      body: { name, parentId: parentId ?? null }
    });
    await persistShelvesPayload({
      levelLabels: res.levelLabels,
      shelves: res.shelves,
      unassignedBooksCount: res.unassignedBooksCount
    });
    return res.shelf;
  }

  async function updateShelf(
    shelfId: string,
    patch: { name?: string; parentId?: string | null; sortOrder?: number }
  ): Promise<void> {
    const res = await apiRequest<{ ok: true } & LibraryShelvesPayload>(`/api/library/shelves/${shelfId}`, {
      method: 'PATCH',
      body: patch
    });
    await persistShelvesPayload({
      levelLabels: res.levelLabels,
      shelves: res.shelves,
      unassignedBooksCount: res.unassignedBooksCount
    });
  }

  async function deleteShelf(
    shelfId: string,
    mode: 'clear' | 'move',
    targetShelfId?: string | null
  ): Promise<void> {
    const res = await apiRequest<{ ok: true } & LibraryShelvesPayload>(`/api/library/shelves/${shelfId}`, {
      method: 'DELETE',
      body: { mode, targetShelfId: targetShelfId ?? null }
    });
    await persistShelvesPayload({
      levelLabels: res.levelLabels,
      shelves: res.shelves,
      unassignedBooksCount: res.unassignedBooksCount
    });
    await syncNow({ forceFullPull: true });
  }

  async function reorderShelves(parentId: string | null, orderedIds: string[]): Promise<void> {
    const res = await apiRequest<{ ok: true } & LibraryShelvesPayload>('/api/library/shelves/reorder', {
      method: 'POST',
      body: { parentId, orderedIds }
    });
    await persistShelvesPayload({
      levelLabels: res.levelLabels,
      shelves: res.shelves,
      unassignedBooksCount: res.unassignedBooksCount
    });
  }

  async function assignBatchShelf(input: {
    bookIds?: string[];
    seriesIds?: string[];
    shelfId: string | null;
  }): Promise<{ updatedCount: number; updatedBookIds: string[] }> {
    const now = new Date().toISOString();
    const bookIds = input.bookIds ?? [];
    const seriesIds = input.seriesIds ?? [];

    if (!navigator.onLine && bookIds.length > 0 && seriesIds.length === 0) {
      for (const bookId of bookIds) {
        const existing = await localDb.mirror_books.get(bookId);
        if (existing) {
          await localDb.mirror_books.put({ ...toPlainClone(existing), shelfId: input.shelfId, updatedAt: now });
        }
        await enqueueOutboxOp({
          id: makeOpId(),
          op: 'SET_SHELF',
          bookId,
          shelfId: input.shelfId,
          timestamp: now
        });
      }
      await hydrateFromLocalCache();
      return { updatedCount: bookIds.length, updatedBookIds: bookIds };
    }

    const res = await apiRequest<{ ok: true; updatedCount: number; updatedBookIds: string[] }>(
      '/api/library/shelves/batch',
      {
        method: 'POST',
        body: {
          bookIds: bookIds.length > 0 ? bookIds : undefined,
          seriesIds: seriesIds.length > 0 ? seriesIds : undefined,
          shelfId: input.shelfId
        }
      }
    );

    if (res.updatedBookIds.length > 0) {
      const updatedSet = new Set(res.updatedBookIds);
      const localUpdates: BookView[] = [];
      for (const b of books.value) {
        if (updatedSet.has(b.id)) {
          localUpdates.push({ ...toPlainClone(b), shelfId: input.shelfId, updatedAt: now });
        }
      }
      if (localUpdates.length > 0) {
        await localDb.mirror_books.bulkPut(localUpdates);
        await hydrateFromLocalCache();
      }
    }
    return { updatedCount: res.updatedCount, updatedBookIds: res.updatedBookIds };
  }

  let pendingSyncRequested = false;
  let pendingSyncForceFull = false;

  async function syncNow(options?: { forceFullPull?: boolean }): Promise<boolean> {
    if (isSyncing.value) {
      // Ne jamais jeter un appel concurrent (ex. fin de photo_commit pendant un series_expand) :
      // on coalescera automatiquement en un unique rattrapage dès la fin du cycle en cours.
      pendingSyncRequested = true;
      if (options?.forceFullPull) pendingSyncForceFull = true;
      return true;
    }

    isSyncing.value = true;
    let nextForceFull = Boolean(options?.forceFullPull);
    let lastSuccess = false;

    try {
      while (true) {
        pendingSyncRequested = false;
        pendingSyncForceFull = false;
        try {
          const authStore = useAuthStore();
          const outcome = await runSyncCycle({
            forceFullPull: nextForceFull,
            libraryId: authStore.profile?.library.id,
            userId: authStore.profile?.user.id
          });
          await hydrateFromLocalCache();
          if (authStore.profile) {
            authStore.profile = { ...authStore.profile, unreadAlertsCount: outcome.unreadAlertsCount };
          }
          lastSuccess = true;
        } catch {
          await hydrateFromLocalCache();
          lastSuccess = false;
        }

        if (!pendingSyncRequested) break;
        nextForceFull = pendingSyncForceFull;
      }
      return lastSuccess;
    } finally {
      isSyncing.value = false;
    }
  }

  /**
   * Changement de statut en lot (avec prise en charge offline via outbox + décisions individuelles pour livres prêtés).
   */
  async function applyBatchStatus(input: {
    bookIds: string[];
    status: OwnershipStatus;
    lentDecisions?: Record<string, 'keep' | 'return_and_delete'>;
  }): Promise<{ offlineQueued: boolean }> {
    const now = new Date().toISOString();

    // Application optimiste immédiate dans IndexedDB + mémoire
    for (const bookId of input.bookIds) {
      const existing = await localDb.mirror_books.get(bookId);
      if (!existing) continue;

      if (input.status === 'none') {
        if (existing.activeLoan) {
          const decision = input.lentDecisions?.[bookId] ?? 'keep';
          if (decision === 'keep') continue;
          await localDb.mirror_loans.where('bookId').equals(bookId).delete();
        }
        await localDb.mirror_books.delete(bookId);
      } else {
        await localDb.mirror_books.put({
          ...existing,
          ownershipStatus: input.status,
          updatedAt: now
        });
      }
    }
    await hydrateFromLocalCache();

    // Tentative serveur directe ; sinon empile dans l'outbox offline
    try {
      await apiRequest('/api/library/books/batch-status', {
        method: 'POST',
        body: input
      });
      await syncNow();
      return { offlineQueued: false };
    } catch {
      for (const bookId of input.bookIds) {
        if (input.status === 'none') {
          const decision = input.lentDecisions?.[bookId];
          if (decision === 'keep') continue;
          if (decision === 'return_and_delete') {
            await enqueueOutboxOp({ id: makeOpId(), op: 'RETURN', bookId, timestamp: now });
          }
        }
        await enqueueOutboxOp({
          id: makeOpId(),
          op: 'SET_STATUS',
          bookId,
          status: input.status,
          timestamp: now
        });
      }
      await hydrateFromLocalCache();
      return { offlineQueued: true };
    }
  }

  async function applyBatchGenres(input: {
    bookIds?: string[];
    seriesIds?: string[];
    mainCategory?: BookMainCategory;
    genres?: string[];
    genresMode?: 'add' | 'replace' | 'remove';
  }): Promise<{ updatedCount: number }> {
    const res = await apiRequest<{ ok: true; updatedCount: number }>('/api/library/books/batch-genres', {
      method: 'POST',
      body: {
        ...(input.bookIds && input.bookIds.length > 0 ? { bookIds: input.bookIds } : {}),
        ...(input.seriesIds && input.seriesIds.length > 0 ? { seriesIds: input.seriesIds } : {}),
        ...(input.mainCategory ? { mainCategory: input.mainCategory } : {}),
        ...(input.genres !== undefined ? { genres: input.genres } : {}),
        ...(input.genresMode ? { genresMode: input.genresMode } : {})
      }
    });
    await syncNow();
    return { updatedCount: res.updatedCount };
  }

  async function lendBooks(input: { bookIds: string[]; borrowerName: string; notes?: string }): Promise<{ offlineQueued: boolean }> {
    const now = new Date().toISOString();
    const cleanBorrower = input.borrowerName.trim();

    for (const bookId of input.bookIds) {
      const existing = await localDb.mirror_books.get(bookId);
      const loanView: ActiveLoanView = {
        id: `local_${makeOpId()}`,
        bookId,
        borrowerName: cleanBorrower,
        loanedAt: now,
        notes: input.notes ?? null
      };
      await localDb.mirror_loans.put(loanView);
      if (existing) {
        await localDb.mirror_books.put({ ...existing, activeLoan: loanView, updatedAt: now });
      }
    }
    await localDb.mirror_contacts.put({ name: cleanBorrower, isFriend: false, lastUsedAt: now });
    await hydrateFromLocalCache();

    try {
      await apiRequest('/api/loans', {
        method: 'POST',
        body: { bookIds: input.bookIds, borrowerName: cleanBorrower, notes: input.notes }
      });
      await syncNow();
      return { offlineQueued: false };
    } catch {
      for (const bookId of input.bookIds) {
        await enqueueOutboxOp({
          id: makeOpId(),
          op: 'LEND',
          bookId,
          borrowerName: cleanBorrower,
          timestamp: now
        });
      }
      await hydrateFromLocalCache();
      return { offlineQueued: true };
    }
  }

  async function returnBooks(bookIds: string[]): Promise<{ offlineQueued: boolean }> {
    const now = new Date().toISOString();

    for (const bookId of bookIds) {
      await localDb.mirror_loans.where('bookId').equals(bookId).delete();
      const existing = await localDb.mirror_books.get(bookId);
      if (existing) {
        await localDb.mirror_books.put({ ...existing, activeLoan: null, updatedAt: now });
      }
    }
    await hydrateFromLocalCache();

    try {
      await apiRequest('/api/loans/return', {
        method: 'POST',
        body: { bookIds }
      });
      await syncNow();
      return { offlineQueued: false };
    } catch {
      for (const bookId of bookIds) {
        await enqueueOutboxOp({
          id: makeOpId(),
          op: 'RETURN',
          bookId,
          timestamp: now
        });
      }
      await hydrateFromLocalCache();
      return { offlineQueued: true };
    }
  }

  // ==================== SCANS HORS-LIGNE MÉMORISÉS ====================

  async function addPendingOfflineScan(isbn13: string): Promise<void> {
    const now = new Date().toISOString();
    await localDb.pending_offline_scans.put({ isbn13, scannedAt: now });
    await enqueueOutboxOp({ id: makeOpId(), op: 'OFFLINE_SCAN', isbn13, timestamp: now });
    await hydrateFromLocalCache();
  }

  async function removePendingOfflineScan(isbn13: string): Promise<void> {
    await localDb.pending_offline_scans.delete(isbn13);
    await hydrateFromLocalCache();
  }

  async function clearPendingOfflineScans(): Promise<void> {
    await localDb.pending_offline_scans.clear();
    await hydrateFromLocalCache();
  }

  async function clearCache(): Promise<void> {
    await clearAllLocalCache();
    books.value = [];
    series.value = [];
    loans.value = [];
    contacts.value = [];
    shelves.value = [];
    shelfLevelLabels.value = [...DEFAULT_SHELF_LEVEL_LABELS];
    pendingOfflineScans.value = [];
    outboxCount.value = 0;
    lastSyncAt.value = null;
    collectionState.value.selectedBookIds = [];
    collectionState.value.selectedSeriesIds = [];
    wishlistState.value.selectedBookIds = [];
    loansState.value.selectedBookIds = [];
    releasesSelectedBookIds.value = [];
    seriesSelectedBookIds.value = {};
    authorSelectedBookIds.value = {};
  }

  // ==================== FICHE LIVRE, COUCHES 3, COUVERTURES, LECTURE & CRÉATION MANUELLE ====================

  async function fetchBookDetail(bookId: string): Promise<BookDetailResponse | null> {
    try {
      const res = await apiRequest<{ ok: true } & BookDetailResponse>(
        `/api/books/${encodeURIComponent(bookId)}`
      );
      await localDb.mirror_books.put(res.book);
      await hydrateFromLocalCache();
      return { book: res.book, seriesContext: res.seriesContext };
    } catch {
      // Repli cache local hors-ligne
      const cached =
        (await localDb.mirror_books.get(bookId)) ??
        books.value.find((b) => b.id === bookId) ??
        null;
      return cached
        ? {
            book: { ...cached, genres: sanitizeSecondaryGenres(cached.genres ?? [], cached.mainCategory) },
            seriesContext: null
          }
        : null;
    }
  }

  async function saveBookOverrides(
    bookId: string,
    patch: LibraryBookOverrides & { propagateGenresToSeries?: boolean; propagateToCentral?: boolean }
  ): Promise<BookView> {
    const res = await apiRequest<{ ok: true; book: BookView }>(
      `/api/library/books/${encodeURIComponent(bookId)}`,
      {
        method: 'PATCH',
        body: patch
      }
    );
    await localDb.mirror_books.put(res.book);
    await syncNow();
    return res.book;
  }

  async function resetBookOverrides(bookId: string): Promise<BookView> {
    const res = await apiRequest<{ ok: true; book: BookView }>(
      `/api/library/books/${encodeURIComponent(bookId)}/overrides`,
      { method: 'DELETE' }
    );
    await localDb.mirror_books.put(res.book);
    await syncNow();
    return res.book;
  }

  async function saveReadingState(
    bookId: string,
    payload: { status: ReadingStatus; rating: number; notes: string }
  ): Promise<{ readingState: UserReadingStateView; offlineQueued: boolean }> {
    const now = new Date().toISOString();
    const optimistic: UserReadingStateView = {
      status: payload.status,
      rating: payload.rating,
      notes: payload.notes,
      updatedAt: now
    };

    const existing = await localDb.mirror_books.get(bookId);
    if (existing) {
      await localDb.mirror_books.put({ ...existing, readingState: optimistic, updatedAt: now });
      await hydrateFromLocalCache();
    }

    try {
      const res = await apiRequest<{ ok: true; readingState: UserReadingStateView }>(
        `/api/reading/${encodeURIComponent(bookId)}`,
        {
          method: 'PUT',
          body: payload
        }
      );
      if (existing) {
        await localDb.mirror_books.put({ ...existing, readingState: res.readingState });
        await hydrateFromLocalCache();
      }
      return { readingState: res.readingState, offlineQueued: false };
    } catch {
      await enqueueOutboxOp({
        id: makeOpId(),
        op: 'SET_READING',
        bookId,
        status: payload.status,
        rating: payload.rating,
        notes: payload.notes,
        timestamp: now
      });
      await hydrateFromLocalCache();
      return { readingState: optimistic, offlineQueued: true };
    }
  }

  async function fetchCoverCandidates(bookId: string, includeExternal = false): Promise<CoverCandidateItem[]> {
    const q = includeExternal ? '?external=1' : '';
    const res = await apiRequest<{ ok: true; covers: CoverCandidateItem[] }>(
      `/api/books/${encodeURIComponent(bookId)}/covers${q}`,
      includeExternal ? { timeoutMs: 30000 } : undefined
    );
    return res.covers;
  }

  async function uploadCoverDataUrl(imageDataUrl: string): Promise<{ coverKey: string; coverUrl: string }> {
    const res = await apiRequest<{ ok: true; coverKey: string; coverUrl: string }>('/api/covers/upload', {
      method: 'POST',
      body: { imageDataUrl }
    });
    return { coverKey: res.coverKey, coverUrl: res.coverUrl };
  }

  async function importCoverUrl(url: string): Promise<{ coverKey: string; coverUrl: string }> {
    const res = await apiRequest<{ ok: true; coverKey: string; coverUrl: string }>('/api/covers/import-url', {
      method: 'POST',
      body: { url }
    });
    return { coverKey: res.coverKey, coverUrl: res.coverUrl };
  }

  async function previewSeriesEditionCovers(
    seriesId: string,
    sourceBookId: string,
    targetEdition: SeriesEditionTargetInput
  ): Promise<SeriesEditionCoverPreviewResponse> {
    const res = await apiRequest<{ ok: true } & SeriesEditionCoverPreviewResponse>(
      `/api/series/${encodeURIComponent(seriesId)}/covers/preview-edition`,
      {
        method: 'POST',
        body: { sourceBookId, targetEdition }
      }
    );
    return res;
  }

  async function applySeriesEditionCovers(
    seriesId: string,
    payload: {
      sourceBookId: string;
      sourceCoverKey: string;
      scope: SeriesCoverPropagationScope;
      bookIds?: string[];
      targetEdition?: SeriesEditionTargetInput | null;
      searchMissingInBackground?: boolean;
    }
  ): Promise<ApplySeriesEditionCoversResponse> {
    const res = await apiRequest<{ ok: true } & ApplySeriesEditionCoversResponse>(
      `/api/series/${encodeURIComponent(seriesId)}/covers/apply-edition`,
      {
        method: 'POST',
        body: {
          sourceBookId: payload.sourceBookId,
          sourceCoverKey: payload.sourceCoverKey,
          scope: payload.scope,
          bookIds: payload.bookIds ?? [],
          targetEdition: payload.targetEdition ?? null,
          searchMissingInBackground: Boolean(payload.searchMissingInBackground)
        }
      }
    );
    await syncNow();
    return {
      appliedBookIds: res.appliedBookIds,
      appliedCount: res.appliedCount,
      missingBookIds: res.missingBookIds,
      backgroundJobId: res.backgroundJobId
    };
  }

  async function resolveIsbnPreview(
    isbn: string,
    channel: AcquisitionChannel = 'manual_isbn'
  ): Promise<BookView | null> {
    const res = await apiRequest<{
      ok: true;
      results: Array<{ found: boolean; book: BookView | null }>;
    }>('/api/books/resolve-isbn', {
      method: 'POST',
      body: { isbns: [isbn], channel, action: 'preview' },
      timeoutMs: 45000
    });
    return res.results[0]?.book ?? null;
  }

  async function logQuickCheckLocalHit(payload: {
    isbn13: string;
    bookId?: string | null;
    title?: string | null;
    ownershipStatus: OwnershipStatus;
    coveredByIntegral?: boolean;
    source?: 'local_mirror' | 'server';
  }): Promise<void> {
    try {
      await apiRequest<{ ok: true }>('/api/books/quick-check-log', {
        method: 'POST',
        body: {
          isbn13: payload.isbn13,
          bookId: payload.bookId ?? null,
          title: payload.title ?? null,
          ownershipStatus: payload.ownershipStatus,
          coveredByIntegral: Boolean(payload.coveredByIntegral),
          source: payload.source ?? 'local_mirror'
        },
        timeoutMs: 5000
      });
    } catch {
      // Journalisation strictement observationnelle (ne bloque jamais le mode rapide / hors-ligne)
    }
  }

  async function createManualBook(input: {
    isbn13?: string;
    title: string;
    authors: string[];
    scriptwriters?: string[];
    illustrators?: string[];
    colorists?: string[];
    seriesName?: string | null;
    seriesId?: string | null;
    volumeNumber?: number | null;
    volumeLabel?: string | null;
    oneShot: boolean;
    expandSeries: boolean;
    isIntegral: boolean;
    includedVolumes: string[];
    publisher?: string | null;
    publishYear?: string | null;
    pageCount?: number | null;
    mainCategory?: BookMainCategory;
    genres: string[];
    coverKey?: string | null;
    ownershipStatus: OwnershipStatus;
  }): Promise<{ book: BookView; enqueuedSeriesExpandJobId: string | null }> {
    const res = await apiRequest<{ ok: true; book: BookView; enqueuedSeriesExpandJobId: string | null }>(
      '/api/books/manual',
      {
        method: 'POST',
        body: input
      }
    );
    await localDb.mirror_books.put(res.book);
    await syncNow();
    return { book: res.book, enqueuedSeriesExpandJobId: res.enqueuedSeriesExpandJobId };
  }

  async function fetchManualMatches(options?: { autoOpenIfPending?: boolean }): Promise<ManualBookMatchSuggestionView[]> {
    try {
      const res = await apiRequest<{ ok: true; matches: ManualBookMatchSuggestionView[] }>(
        '/api/library/manual-matches'
      );
      manualMatches.value = res.matches;
      if (options?.autoOpenIfPending && res.matches.length > 0 && !manualMatchAutoPrompted.value) {
        manualMatchAutoPrompted.value = true;
        manualMatchModalOpen.value = true;
      }
      return res.matches;
    } catch {
      return manualMatches.value;
    }
  }

  function openManualMatchModal(): void {
    if (manualMatches.value.length > 0) {
      manualMatchModalOpen.value = true;
    }
  }

  function closeManualMatchModal(): void {
    manualMatchModalOpen.value = false;
  }

  async function mergeManualMatch(
    manualBookId: string,
    payload: { targetIsbn13?: string; overrides?: LibraryBookOverrides }
  ): Promise<{ oldBookId: string; book: BookView }> {
    const res = await apiRequest<{ ok: true; oldBookId: string; book: BookView }>(
      `/api/library/manual-matches/${encodeURIComponent(manualBookId)}/merge`,
      {
        method: 'POST',
        body: payload,
        timeoutMs: 45000
      }
    );
    manualMatches.value = manualMatches.value.filter((m) => m.manualBookId !== manualBookId);
    if (manualMatches.value.length === 0) {
      manualMatchModalOpen.value = false;
    }
    await localDb.mirror_books.delete(manualBookId).catch(() => {});
    await localDb.mirror_books.put(res.book);
    await syncNow();
    return { oldBookId: res.oldBookId, book: res.book };
  }

  async function rejectManualMatch(manualBookId: string): Promise<void> {
    await apiRequest<{ ok: true }>(
      `/api/library/manual-matches/${encodeURIComponent(manualBookId)}/reject`,
      { method: 'POST' }
    );
    manualMatches.value = manualMatches.value.filter((m) => m.manualBookId !== manualBookId);
    if (manualMatches.value.length === 0) {
      manualMatchModalOpen.value = false;
    }
  }

  async function mergeBooks(input: {
    keepBookId: string;
    dropBookId: string;
    overrides?: LibraryBookOverrides;
  }): Promise<{ keepBookId: string; dropBookId: string; book: BookView }> {
    const res = await apiRequest<{ ok: true; keepBookId: string; dropBookId: string; book: BookView }>(
      '/api/library/books/merge',
      {
        method: 'POST',
        body: input
      }
    );
    await localDb.mirror_books.delete(input.dropBookId).catch(() => {});
    await localDb.mirror_books.put(res.book);
    books.value = [...books.value.filter((b) => b.id !== input.dropBookId && b.id !== res.book.id), res.book];
    await syncNow({ forceFullPull: true });
    return { keepBookId: res.keepBookId, dropBookId: res.dropBookId, book: res.book };
  }

  async function muteManualMatch(manualBookId: string): Promise<void> {
    await apiRequest<{ ok: true }>(
      `/api/library/manual-matches/${encodeURIComponent(manualBookId)}/mute`,
      { method: 'POST' }
    );
    manualMatches.value = manualMatches.value.filter((m) => m.manualBookId !== manualBookId);
    if (manualMatches.value.length === 0) {
      manualMatchModalOpen.value = false;
    }
  }

  function resetState(): void {
    books.value = [];
    series.value = [];
    loans.value = [];
    contacts.value = [];
    shelves.value = [];
    shelfLevelLabels.value = [...DEFAULT_SHELF_LEVEL_LABELS];
    pendingOfflineScans.value = [];
    outboxCount.value = 0;
    lastSyncAt.value = null;
    isSyncing.value = false;
    isHydrated.value = false;
    manualMatches.value = [];
    manualMatchModalOpen.value = false;
    manualMatchAutoPrompted.value = false;
    navBookIds.value = [];
    releasesSelectedBookIds.value = [];
    seriesSelectedBookIds.value = {};
    authorSelectedBookIds.value = {};
    collectionState.value = {
      tab: 'books',
      filters: createEmptyListFilters(),
      sortBy: 'date',
      page: 1,
      pageSize: 20,
      scrollY: 0,
      selectedBookIds: [],
      selectedSeriesIds: []
    };
    wishlistState.value = {
      filters: createEmptyListFilters(),
      sortBy: 'alpha',
      page: 1,
      pageSize: 20,
      scrollY: 0,
      selectedBookIds: []
    };
    loansState.value = {
      mode: 'borrower',
      filters: createEmptyListFilters(),
      page: 1,
      pageSize: 20,
      scrollY: 0,
      selectedBookIds: []
    };
  }

  return {
    books,
    series,
    loans,
    contacts,
    shelves,
    shelfLevelLabels,
    shelfMap,
    shelfTree,
    unassignedOwnedBooksCount,
    getShelfPath,
    refreshShelves,
    updateShelfConfig,
    createShelf,
    updateShelf,
    deleteShelf,
    reorderShelves,
    assignBatchShelf,
    pendingOfflineScans,
    outboxCount,
    lastSyncAt,
    isSyncing,
    isHydrated,
    manualMatches,
    manualMatchModalOpen,
    fetchManualMatches,
    openManualMatchModal,
    closeManualMatchModal,
    mergeManualMatch,
    rejectManualMatch,
    muteManualMatch,
    navBookIds,
    setNavigationList,
    clearNavigationList,
    collectionState,
    wishlistState,
    loansState,
    releasesSelectedBookIds,
    seriesSelectedBookIds,
    authorSelectedBookIds,
    ownedBooks,
    wishedBooks,
    lentBooks,
    oneshotOwnedBooks,
    recentOwnedBooks,
    hydrateFromLocalCache,
    syncNow,
    applyBatchStatus,
    applyBatchGenres,
    lendBooks,
    returnBooks,
    addPendingOfflineScan,
    removePendingOfflineScan,
    clearPendingOfflineScans,
    clearCache,
    fetchBookDetail,
    saveBookOverrides,
    resetBookOverrides,
    saveReadingState,
    fetchCoverCandidates,
    uploadCoverDataUrl,
    importCoverUrl,
    previewSeriesEditionCovers,
    applySeriesEditionCovers,
    resolveIsbnPreview,
    logQuickCheckLocalHit,
    createManualBook,
    mergeBooks,
    resetState
  };
});
