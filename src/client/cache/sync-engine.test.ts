// src/client/cache/sync-engine.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActiveLoanView, BookView, SeriesView } from '../../shared/types/domain.types';
import type { SyncOutboxOperation } from '../../shared/schemas';

const { mockDb, apiRequestMock } = vi.hoisted(() => {
  // Table en mémoire reproduisant exactement les opérations Dexie utilisées par sync-engine.ts
  function createMemTable<T extends Record<string, any>>(keyField: string) {
    const store = new Map<string, T>();
    return {
      _store: store,
      async get(key: string): Promise<T | undefined> {
        return store.get(key);
      },
      async put(item: T): Promise<string> {
        const k = String(item[keyField]);
        store.set(k, structuredClone(item));
        return k;
      },
      async bulkPut(items: T[]): Promise<void> {
        for (const item of items) {
          store.set(String(item[keyField]), structuredClone(item));
        }
      },
      async delete(key: string): Promise<void> {
        store.delete(key);
      },
      async bulkDelete(keys: string[]): Promise<void> {
        for (const k of keys) store.delete(k);
      },
      async clear(): Promise<void> {
        store.clear();
      },
      async count(): Promise<number> {
        return store.size;
      },
      async toArray(): Promise<T[]> {
        return [...store.values()].map((v) => structuredClone(v));
      },
      orderBy(field: string) {
        return {
          toArray: async (): Promise<T[]> =>
            [...store.values()]
              .sort((a, b) => String(a[field] ?? '').localeCompare(String(b[field] ?? '')))
              .map((v) => structuredClone(v))
        };
      }
    };
  }

  return {
    mockDb: {
      mirror_books: createMemTable<BookView>('id'),
      mirror_series: createMemTable<SeriesView>('id'),
      mirror_loans: createMemTable<ActiveLoanView>('id'),
      mirror_contacts: createMemTable<{ name: string; isFriend: boolean; lastUsedAt: string | null }>('name'),
      mirror_shelves: createMemTable<{ id: string; parentId: string | null; level: 1 | 2 | 3; name: string; sortOrder: number; createdAt: string; updatedAt: string }>('id'),
      outbox: createMemTable<SyncOutboxOperation>('id'),
      pending_offline_scans: createMemTable<{ isbn13: string; scannedAt: string }>('isbn13'),
      meta: createMemTable<{ key: string; value: string }>('key'),
      async transaction(_mode: string, _tables: unknown[], fn: () => Promise<void>) {
        return fn();
      }
    },
    apiRequestMock: vi.fn()
  };
});

vi.mock('./indexeddb', () => ({
  localDb: mockDb
}));

vi.mock('../api/client', () => ({
  apiRequest: (...args: unknown[]) => apiRequestMock(...args)
}));

import { enqueueOutboxOp, runSyncCycle } from './sync-engine';

function makeBook(id: string, title = `Livre ${id}`): BookView {
  return {
    id,
    title,
    ownershipStatus: 'owned'
  } as BookView;
}

describe('sync-engine (PUSH avant PULL)', () => {
  beforeEach(async () => {
    apiRequestMock.mockReset();
    await Promise.all([
      mockDb.mirror_books.clear(),
      mockDb.mirror_series.clear(),
      mockDb.mirror_loans.clear(),
      mockDb.mirror_contacts.clear(),
      mockDb.outbox.clear(),
      mockDb.pending_offline_scans.clear(),
      mockDb.meta.clear()
    ]);
  });

  it('pousse strictement toute l’outbox triée par timestamp AVANT le pull, puis purge les opérations traitées', async () => {
    const opLate: SyncOutboxOperation = {
      id: 'op_2',
      op: 'SET_STATUS',
      timestamp: '2026-12-05T10:02:00.000Z',
      bookId: 'b2',
      status: 'owned'
    };
    const opEarly: SyncOutboxOperation = {
      id: 'op_1',
      op: 'SET_STATUS',
      timestamp: '2026-12-05T10:01:00.000Z',
      bookId: 'b1',
      status: 'wish'
    };
    await enqueueOutboxOp(opLate);
    await enqueueOutboxOp(opEarly);

    const callOrder: string[] = [];
    apiRequestMock.mockImplementation(async (url: string, opts?: { method?: string; body?: any }) => {
      callOrder.push(`${opts?.method ?? 'GET'} ${url}`);
      if (url === '/api/sync/push') {
        expect(opts?.body?.operations?.map((o: SyncOutboxOperation) => o.id)).toEqual(['op_1', 'op_2']);
        return {
          ok: true,
          serverTime: '2026-12-05T10:03:00.000Z',
          results: [
            { id: 'op_1', applied: true },
            { id: 'op_2', applied: true }
          ]
        };
      }
      return {
        ok: true,
        serverTime: '2026-12-05T10:03:01.000Z',
        isFullSync: true,
        books: [makeBook('b1'), makeBook('b2')],
        totalActiveBooksCount: 2,
        series: [],
        deletedBookIds: [],
        loans: [],
        contacts: [],
        unreadAlertsCount: 3
      };
    });

    const summary = await runSyncCycle({ libraryId: 'lib_1' });

    expect(callOrder).toEqual(['POST /api/sync/push', 'GET /api/sync/pull']);
    expect(summary).toEqual({ pushedCount: 2, pulledBooksCount: 2, unreadAlertsCount: 3 });
    expect(await mockDb.outbox.count()).toBe(0);
    expect(await mockDb.mirror_books.count()).toBe(2);
    expect((await mockDb.meta.get('last_sync_at'))?.value).toBe('2026-12-05T10:03:01.000Z');
  });

  it('n’exécute jamais le PULL et conserve l’outbox intacte si le PUSH échoue (hors-ligne / 500)', async () => {
    await enqueueOutboxOp({
      id: 'op_keep',
      op: 'SET_STATUS',
      timestamp: '2026-12-05T10:05:00.000Z',
      bookId: 'b1',
      status: 'owned'
    });

    apiRequestMock.mockRejectedValueOnce(new Error('Network offline'));

    await expect(runSyncCycle({ libraryId: 'lib_1' })).rejects.toThrow('Network offline');
    expect(apiRequestMock).toHaveBeenCalledTimes(1);
    expect(apiRequestMock).toHaveBeenCalledWith('/api/sync/push', expect.objectContaining({ method: 'POST' }));
    expect(await mockDb.outbox.count()).toBe(1);
  });

  it('purge l’ancien cache local et force un full pull lors d’un changement de foyer (libraryId)', async () => {
    await mockDb.meta.put({ key: 'last_library_id', value: 'lib_old' });
    await mockDb.meta.put({ key: 'last_sync_at', value: '2026-12-04T08:00:00.000Z' });
    await mockDb.mirror_books.put(makeBook('old_book'));
    await enqueueOutboxOp({
      id: 'op_old_lib',
      op: 'SET_STATUS',
      timestamp: '2026-12-04T08:01:00.000Z',
      bookId: 'old_book',
      status: 'owned'
    });

    apiRequestMock.mockResolvedValueOnce({
      ok: true,
      serverTime: '2026-12-05T10:10:00.000Z',
      isFullSync: true,
      books: [makeBook('new_book')],
      totalActiveBooksCount: 1,
      series: [],
      deletedBookIds: [],
      loans: [],
      contacts: [],
      unreadAlertsCount: 0
    });

    const summary = await runSyncCycle({ libraryId: 'lib_new' });

    // L'ancienne outbox du foyer précédent ne doit pas être poussée vers le nouveau foyer
    expect(apiRequestMock).toHaveBeenCalledTimes(1);
    expect(apiRequestMock).toHaveBeenCalledWith('/api/sync/pull');
    expect(summary.pushedCount).toBe(0);
    expect((await mockDb.mirror_books.toArray()).map((b) => b.id)).toEqual(['new_book']);
    expect((await mockDb.meta.get('last_library_id'))?.value).toBe('lib_new');
  });

  it('applique les suppressions incrémentales (deletedBookIds) sur pull delta (?since=...)', async () => {
    await mockDb.meta.put({ key: 'last_library_id', value: 'lib_1' });
    await mockDb.meta.put({ key: 'last_sync_at', value: '2026-12-05T09:00:00.000Z' });
    await mockDb.mirror_books.bulkPut([makeBook('b1'), makeBook('b2')]);

    apiRequestMock.mockResolvedValueOnce({
      ok: true,
      serverTime: '2026-12-05T10:00:00.000Z',
      isFullSync: false,
      books: [makeBook('b3')],
      totalActiveBooksCount: 2,
      series: [],
      deletedBookIds: ['b1'],
      loans: [],
      contacts: [],
      unreadAlertsCount: 1
    });

    await runSyncCycle({ libraryId: 'lib_1' });

    expect(apiRequestMock).toHaveBeenCalledWith(
      '/api/sync/pull?since=2026-12-05T09%3A00%3A00.000Z'
    );
    const ids = (await mockDb.mirror_books.toArray()).map((b) => b.id).sort();
    expect(ids).toEqual(['b2', 'b3']);
  });

  it('auto-réconcilie par un unique full pull si le total local diverge de totalActiveBooksCount', async () => {
    await mockDb.meta.put({ key: 'last_library_id', value: 'lib_1' });
    await mockDb.meta.put({ key: 'last_sync_at', value: '2026-12-05T09:00:00.000Z' });
    await mockDb.mirror_books.put(makeBook('b1'));

    apiRequestMock
      .mockResolvedValueOnce({
        ok: true,
        serverTime: '2026-12-05T10:00:00.000Z',
        isFullSync: false,
        books: [],
        totalActiveBooksCount: 3, // divergence : 1 local vs 3 serveur
        series: [],
        deletedBookIds: [],
        loans: [],
        contacts: [],
        unreadAlertsCount: 0
      })
      .mockResolvedValueOnce({
        ok: true,
        serverTime: '2026-12-05T10:00:01.000Z',
        isFullSync: true,
        books: [makeBook('b1'), makeBook('b2'), makeBook('b3')],
        totalActiveBooksCount: 3,
        series: [],
        deletedBookIds: [],
        loans: [],
        contacts: [],
        unreadAlertsCount: 0
      });

    const summary = await runSyncCycle({ libraryId: 'lib_1' });

    expect(apiRequestMock).toHaveBeenCalledTimes(2);
    expect(apiRequestMock).toHaveBeenNthCalledWith(
      1,
      '/api/sync/pull?since=2026-12-05T09%3A00%3A00.000Z'
    );
    expect(apiRequestMock).toHaveBeenNthCalledWith(2, '/api/sync/pull');
    expect(summary.pulledBooksCount).toBe(3);
    expect(await mockDb.mirror_books.count()).toBe(3);
  });

  it('purge les scans hors-ligne et le cache couvertures PWA si un fullSync serveur renvoie 0 livre', async () => {
    await mockDb.pending_offline_scans.put({
      isbn13: '9782012101333',
      scannedAt: '2026-12-05T09:00:00.000Z'
    });
    const deleteCacheMock = vi.fn(async () => true);
    const prevCaches = (globalThis as { caches?: unknown }).caches;
    (globalThis as { caches?: unknown }).caches = { delete: deleteCacheMock };

    try {
      apiRequestMock.mockResolvedValueOnce({
        ok: true,
        serverTime: '2026-12-05T10:15:00.000Z',
        isFullSync: true,
        books: [],
        totalActiveBooksCount: 0,
        series: [],
        deletedBookIds: [],
        loans: [],
        contacts: [],
        unreadAlertsCount: 0
      });

      await runSyncCycle({ forceFullPull: true, libraryId: 'lib_1' });

      expect(await mockDb.pending_offline_scans.count()).toBe(0);
      expect(deleteCacheMock).toHaveBeenCalledWith('biblio-covers-v2');
    } finally {
      if (prevCaches === undefined) {
        delete (globalThis as { caches?: unknown }).caches;
      } else {
        (globalThis as { caches?: unknown }).caches = prevCaches;
      }
    }
  });

  it('purge outbox, miroir et pending_offline_scans si userId change dans le même foyer (étanchéité appareil partagé)', async () => {
    await mockDb.meta.put({ key: 'last_library_id', value: 'lib_shared' });
    await mockDb.meta.put({ key: 'last_user_id', value: 'usr_a' });
    await mockDb.meta.put({ key: 'last_sync_at', value: '2026-12-05T09:00:00.000Z' });
    await mockDb.mirror_books.put(makeBook('b_private_reading'));
    await mockDb.pending_offline_scans.put({
      isbn13: '9782203001039',
      scannedAt: '2026-12-05T09:05:00.000Z'
    });
    await enqueueOutboxOp({
      id: 'op_user_a_reading',
      op: 'SET_READING',
      timestamp: '2026-12-05T09:06:00.000Z',
      bookId: 'b_private_reading',
      status: 'read',
      rating: 5,
      notes: 'Note privée de A'
    });

    apiRequestMock.mockResolvedValueOnce({
      ok: true,
      serverTime: '2026-12-05T10:20:00.000Z',
      isFullSync: true,
      books: [makeBook('b_fresh')],
      totalActiveBooksCount: 1,
      series: [],
      deletedBookIds: [],
      loans: [],
      contacts: [],
      unreadAlertsCount: 0
    });

    const summary = await runSyncCycle({ libraryId: 'lib_shared', userId: 'usr_b' });

    // Aucun PUSH de l'outbox de usr_a ne doit avoir lieu ! Uniquement un full PULL propre pour usr_b.
    expect(apiRequestMock).toHaveBeenCalledTimes(1);
    expect(apiRequestMock).toHaveBeenCalledWith('/api/sync/pull');
    expect(summary.pushedCount).toBe(0);
    expect(await mockDb.pending_offline_scans.count()).toBe(0);
    expect(await mockDb.outbox.count()).toBe(0);
    expect((await mockDb.meta.get('last_user_id'))?.value).toBe('usr_b');
  });
});
