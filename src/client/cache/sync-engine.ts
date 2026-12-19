// src/client/cache/sync-engine.ts
// Moteur de synchronisation unique : PUSH outbox d'abord, PULL delta ensuite (garantit zéro écrasement d'action hors-ligne).

import { apiRequest } from '../api/client';
import type {
  ActiveLoanView,
  BookView,
  SeriesView,
  ShelfItem,
  ShelfLevelLabels
} from '../../shared/types/domain.types';
import type { SyncOutboxOperation } from '../../shared/schemas';
import { localDb, type CachedLoanContact } from './indexeddb';

interface SyncPushResponse {
  ok: true;
  serverTime: string;
  results: Array<{ id: string; applied: boolean; reason?: string }>;
}

interface SyncPullResponse {
  ok: true;
  serverTime: string;
  isFullSync: boolean;
  books: BookView[];
  totalActiveBooksCount?: number;
  series: SeriesView[];
  deletedBookIds: string[];
  loans: ActiveLoanView[];
  contacts: CachedLoanContact[];
  unreadAlertsCount: number;
  shelves?: ShelfItem[];
  shelfLevelLabels?: ShelfLevelLabels;
}

const LAST_SYNC_META_KEY = 'last_sync_at';
const LAST_LIBRARY_ID_META_KEY = 'last_library_id';
const LAST_USER_ID_META_KEY = 'last_user_id';
export const SHELF_LEVEL_LABELS_META_KEY = 'shelf_level_labels';

export async function enqueueOutboxOp(op: SyncOutboxOperation): Promise<void> {
  await localDb.outbox.put(op);
}

/**
 * Exécute un cycle complet `PUSH -> PULL` contre le serveur.
 * 0. Si le foyer actif a changé (nouveau compte / base réinitialisée), purge l'ancien cache local avant un full pull.
 * 1. Pousse toute l'`outbox` datée au serveur (avant tout pull).
 * 2. Tire le delta depuis `last_sync_at` (ou snapshot complet au premier chargement).
 * 3. Met à jour le miroir IndexedDB (sans images base64).
 */
export async function runSyncCycle(options?: {
  forceFullPull?: boolean;
  libraryId?: string;
  userId?: string;
  _reconciled?: boolean;
}): Promise<{
  pushedCount: number;
  pulledBooksCount: number;
  unreadAlertsCount: number;
}> {
  let forceFullPull = Boolean(options?.forceFullPull);

  if (options?.libraryId || options?.userId) {
    const [prevLib, prevUser] = await Promise.all([
      localDb.meta.get(LAST_LIBRARY_ID_META_KEY),
      localDb.meta.get(LAST_USER_ID_META_KEY)
    ]);
    const libraryChanged = Boolean(options.libraryId && prevLib?.value && prevLib.value !== options.libraryId);
    const userChanged = Boolean(options.userId && prevUser?.value && prevUser.value !== options.userId);
    if (libraryChanged || userChanged) {
      await Promise.all([
        localDb.mirror_books.clear(),
        localDb.mirror_series.clear(),
        localDb.mirror_loans.clear(),
        localDb.mirror_contacts.clear(),
        localDb.mirror_shelves.clear(),
        localDb.outbox.clear(),
        localDb.pending_offline_scans.clear(),
        localDb.meta.delete(LAST_SYNC_META_KEY),
        localDb.meta.delete(SHELF_LEVEL_LABELS_META_KEY)
      ]);
      forceFullPull = true;
    }
    if (options.libraryId) {
      await localDb.meta.put({ key: LAST_LIBRARY_ID_META_KEY, value: options.libraryId });
    }
    if (options.userId) {
      await localDb.meta.put({ key: LAST_USER_ID_META_KEY, value: options.userId });
    }
  }

  // ÉTAPE 1 : PUSH outbox d'abord
  const pendingOps = await localDb.outbox.orderBy('timestamp').toArray();
  let pushedCount = 0;

  if (pendingOps.length > 0) {
    const pushRes = await apiRequest<SyncPushResponse>('/api/sync/push', {
      method: 'POST',
      body: { operations: pendingOps }
    });
    pushedCount = pushRes.results.length;
    const processedIds = pushRes.results.map((r) => r.id);
    if (processedIds.length > 0) {
      await localDb.outbox.bulkDelete(processedIds);
    }
  }

  // ÉTAPE 2 : PULL delta ensuite
  const lastMeta = forceFullPull ? undefined : await localDb.meta.get(LAST_SYNC_META_KEY);
  const query = lastMeta?.value ? `?since=${encodeURIComponent(lastMeta.value)}` : '';
  const pullRes = await apiRequest<SyncPullResponse>(`/api/sync/pull${query}`);

  // ÉTAPE 3 : Mise à jour atomique du miroir IndexedDB
  await localDb.transaction(
    'rw',
    [
      localDb.mirror_books,
      localDb.mirror_series,
      localDb.mirror_loans,
      localDb.mirror_contacts,
      localDb.mirror_shelves,
      localDb.meta
    ],
    async () => {
      if (pullRes.isFullSync) {
        await localDb.mirror_books.clear();
        await localDb.mirror_series.clear();
      } else if (pullRes.deletedBookIds.length > 0) {
        await localDb.mirror_books.bulkDelete(pullRes.deletedBookIds);
      }

      if (pullRes.books.length > 0) {
        await localDb.mirror_books.bulkPut(pullRes.books);
      }

      await localDb.mirror_series.clear();
      if (pullRes.series.length > 0) {
        await localDb.mirror_series.bulkPut(pullRes.series);
      }

      await localDb.mirror_loans.clear();
      if (pullRes.loans.length > 0) {
        await localDb.mirror_loans.bulkPut(pullRes.loans);
      }

      await localDb.mirror_contacts.clear();
      if (pullRes.contacts.length > 0) {
        await localDb.mirror_contacts.bulkPut(pullRes.contacts);
      }

      if (Array.isArray(pullRes.shelves)) {
        await localDb.mirror_shelves.clear();
        if (pullRes.shelves.length > 0) {
          await localDb.mirror_shelves.bulkPut(pullRes.shelves);
        }
      }

      if (Array.isArray(pullRes.shelfLevelLabels)) {
        await localDb.meta.put({
          key: SHELF_LEVEL_LABELS_META_KEY,
          value: JSON.stringify(pullRes.shelfLevelLabels)
        });
      }

      await localDb.meta.put({ key: LAST_SYNC_META_KEY, value: pullRes.serverTime });
    }
  );

  // Si la base serveur est entièrement vide lors d'un fullSync (ex. remise à zéro catalogue),
  // purger également les scans en attente et le cache binaire couvertures PWA.
  if (pullRes.isFullSync && pullRes.books.length === 0) {
    await localDb.pending_offline_scans.clear();
    if (typeof caches !== 'undefined') {
      await caches.delete('biblio-covers-v2').catch(() => {});
    }
  }

  // Auto-réconciliation : si après un pull incrémental le nombre de livres en cache local
  // diverge du total actif serveur (ex. delta manqué ou concurrence batch), on refait 1 pull complet.
  if (
    !pullRes.isFullSync &&
    !options?._reconciled &&
    typeof pullRes.totalActiveBooksCount === 'number'
  ) {
    const localCount = await localDb.mirror_books.count();
    if (localCount !== pullRes.totalActiveBooksCount) {
      return runSyncCycle({
        ...options,
        forceFullPull: true,
        _reconciled: true
      });
    }
  }

  return {
    pushedCount,
    pulledBooksCount: pullRes.books.length,
    unreadAlertsCount: pullRes.unreadAlertsCount
  };
}
