// src/client/stores/scan.store.isolation.test.ts
// Vérifie l'étanchéité stricte de l'historique Scan simple / Rafale / Recherche texte par compte + foyer,
// la purge automatique de l'ancienne clé globale non scopée (`biblio_recent_search_history_v1`), et `resetState()`.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useAuthStore, type AuthProfile } from './auth.store';
import { useLibraryStore } from './library.store';
import { formatSearchQueryLabel, useScanStore } from './scan.store';
import type { BookView } from '../../shared/types/domain.types';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    }
  };
}

function makeProfile(userId: string, libraryId: string, username: string): AuthProfile {
  return {
    user: {
      id: userId,
      username,
      email: `${username.toLowerCase()}@example.com`,
      isAdmin: false,
      theme: 'editorial-light',
      locale: 'fr',
      onboardingNotifSeen: true,
      tutorialSeen: true,
      createdAt: '2026-01-01T00:00:00.000Z'
    },
    library: {
      id: libraryId,
      name: `Foyer ${username}`,
      role: 'owner',
      familyInviteCode: 'FAM-123',
      friendShareToken: 'PUB-123',
      detachPolicy: 'member_choice',
      members: []
    },
    defaultGenres: [],
    aiQuota: { monthKey: '2026-12', used: 0, limit: 50, remaining: 50 },
    unreadAlertsCount: 0
  };
}

describe('useScanStore — étanchéité de l’historique entre comptes et foyers', () => {
  beforeEach(() => {
    const storage = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true
    });
    setActivePinia(createPinia());
  });

  it('purge l’ancienne clé globale non scopée et isole strictement l’historique par compte + foyer', () => {
    // Simule un ancien historique global présent dans localStorage avant la v1.11.0-dev.2
    localStorage.setItem(
      'biblio_recent_search_history_v1',
      JSON.stringify([
        {
          id: 'legacy_1',
          source: 'simple',
          action: 'owned',
          title: 'Scan global fuité',
          count: 1,
          createdAt: new Date().toISOString()
        }
      ])
    );

    const authStore = useAuthStore();
    const scanStore = useScanStore();

    // L'ancienne clé globale doit avoir été purgée dès l'initialisation
    expect(localStorage.getItem('biblio_recent_search_history_v1')).toBeNull();
    expect(scanStore.recentSearchHistory).toEqual([]);

    // 1. Connexion Mathieu (foyer lib_mathieu) -> enregistre un scan
    authStore.hydrateProfile(makeProfile('usr_mathieu', 'lib_mathieu', 'Mathieu'));
    scanStore.reloadRecentSearchHistoryForCurrentUser();
    scanStore.recordRecentSearchHistory({
      source: 'burst',
      action: 'owned',
      title: 'Astérix chez les Bretons',
      count: 1,
      bookId: 'bk_1'
    });
    expect(scanStore.recentSearchHistory).toHaveLength(1);
    expect(scanStore.recentSearchHistory[0].title).toBe('Astérix chez les Bretons');

    // 2. Déconnexion + connexion Roland (foyer lib_roland) -> ZERO fuite du scan de Mathieu !
    scanStore.resetState();
    authStore.hydrateProfile(makeProfile('usr_roland', 'lib_roland', 'Roland'));
    scanStore.reloadRecentSearchHistoryForCurrentUser();
    expect(scanStore.recentSearchHistory).toEqual([]);

    scanStore.recordRecentSearchHistory({
      source: 'simple',
      action: 'wish',
      title: 'Blacksad T1',
      count: 1,
      bookId: 'bk_2'
    });
    expect(scanStore.recentSearchHistory).toHaveLength(1);
    expect(scanStore.recentSearchHistory[0].title).toBe('Blacksad T1');

    // 3. Même foyer que Mathieu mais autre compte (conjoint) -> étanche aussi par compte !
    scanStore.resetState();
    authStore.hydrateProfile(makeProfile('usr_conjoint', 'lib_mathieu', 'Conjoint'));
    scanStore.reloadRecentSearchHistoryForCurrentUser();
    expect(scanStore.recentSearchHistory).toEqual([]);

    // 4. Retour sur le compte de Mathieu -> retrouve uniquement son propre historique
    scanStore.resetState();
    authStore.hydrateProfile(makeProfile('usr_mathieu', 'lib_mathieu', 'Mathieu'));
    scanStore.reloadRecentSearchHistoryForCurrentUser();
    expect(scanStore.recentSearchHistory).toHaveLength(1);
    expect(scanStore.recentSearchHistory[0].title).toBe('Astérix chez les Bretons');
  });

  it('vide tous les états mémoire (rafale, recherche, bandeau, historique) sur resetState()', () => {
    const authStore = useAuthStore();
    const scanStore = useScanStore();

    authStore.hydrateProfile(makeProfile('usr_mathieu', 'lib_mathieu', 'Mathieu'));
    scanStore.reloadRecentSearchHistoryForCurrentUser();
    scanStore.burstItems.push({
      isbn13: '9782203001039',
      status: 'found',
      book: null,
      scannedAt: new Date().toISOString()
    });
    scanStore.burstSelectedBookIds.push('bk_1');
    scanStore.searchForm.title = 'Tintin';
    scanStore.hasSearched = true;
    scanStore.setCommitBanner('Ajouté !', 'owned');

    scanStore.resetState();

    expect(scanStore.burstItems).toEqual([]);
    expect(scanStore.burstSelectedBookIds).toEqual([]);
    expect(scanStore.recentSearchHistory).toEqual([]);
    expect(scanStore.searchForm.title).toBe('');
    expect(scanStore.hasSearched).toBe(false);
    expect(scanStore.lastCommitBanner).toBeNull();
  });

  it('enregistre dans l’historique tout scan rafale (trouvé ou introuvable) sans action, et fusionne sans doublon si validé ensuite', async () => {
    const authStore = useAuthStore();
    const libraryStore = useLibraryStore();
    const scanStore = useScanStore();

    authStore.hydrateProfile(makeProfile('usr_mathieu', 'lib_mathieu', 'Mathieu'));
    scanStore.reloadRecentSearchHistoryForCurrentUser();

    const fakeBook = {
      id: 'bk_t1',
      title: 'Tintin au Tibet',
      primaryIsbn13: '9782203001190',
      coverUrl: '/api/covers/tintin.webp',
      ownershipStatus: 'none'
    } as unknown as BookView;

    const spy = vi.spyOn(libraryStore, 'resolveIsbnPreview').mockImplementation(async (isbn: string) => {
      if (isbn === '9782203001190') return fakeBook;
      return null;
    });

    // 1. Scan rafale d'un livre trouvé (aucune action Collection/Wishlist réalisée)
    const r1 = scanStore.captureBurstIsbn('9782203001190');
    expect(r1.status).toBe('added');
    await vi.waitFor(() => {
      expect(scanStore.burstItems[0]?.status).toBe('found');
    });

    expect(scanStore.recentSearchHistory).toHaveLength(1);
    expect(scanStore.recentSearchHistory[0]).toMatchObject({
      source: 'burst',
      action: 'consulted',
      title: 'Tintin au Tibet',
      bookId: 'bk_t1',
      isbn13: '9782203001190',
      coverUrl: '/api/covers/tintin.webp'
    });

    // 2. Scan rafale d'un ISBN introuvable -> retenu également dans l'historique
    const r2 = scanStore.captureBurstIsbn('9782203001206');
    expect(r2.status).toBe('added');
    await vi.waitFor(() => {
      expect(scanStore.burstItems[0]?.status).toBe('not_found');
    });

    expect(scanStore.recentSearchHistory).toHaveLength(2);
    expect(scanStore.recentSearchHistory[0]).toMatchObject({
      source: 'burst',
      action: 'not_found',
      title: '9782203001206',
      bookId: null,
      isbn13: '9782203001206'
    });

    // 3. Si le livre consulté est ensuite validé en Collection, son entrée est promue sans doublon
    scanStore.recordRecentSearchHistory({
      source: 'burst',
      action: 'owned',
      title: 'Tintin au Tibet',
      count: 1,
      bookId: 'bk_t1',
      isbn13: '9782203001190',
      coverUrl: '/api/covers/tintin.webp'
    });
    expect(scanStore.recentSearchHistory).toHaveLength(2);
    expect(scanStore.recentSearchHistory[0]).toMatchObject({
      source: 'burst',
      action: 'owned',
      bookId: 'bk_t1'
    });

    // 4. Si l'ISBN introuvable est ensuite créé manuellement, son entrée `not_found` est remplacée sans doublon
    scanStore.resolveBurstEntryWithCreatedBook('9782203001206', {
      id: 'bk_created',
      title: 'Album rare créé',
      primaryIsbn13: '9782203001206',
      coverUrl: null,
      ownershipStatus: 'owned'
    } as unknown as BookView);
    expect(scanStore.recentSearchHistory).toHaveLength(2);
    expect(scanStore.recentSearchHistory[0]).toMatchObject({
      source: 'burst',
      action: 'owned',
      title: 'Album rare créé',
      bookId: 'bk_created',
      isbn13: '9782203001206'
    });

    spy.mockRestore();
  });

  it('formate et déduplique les recherches textuelles et consultations scan simple', () => {
    const authStore = useAuthStore();
    const scanStore = useScanStore();

    authStore.hydrateProfile(makeProfile('usr_mathieu', 'lib_mathieu', 'Mathieu'));
    scanStore.reloadRecentSearchHistoryForCurrentUser();

    expect(
      formatSearchQueryLabel({
        title: '',
        series: 'Astérix',
        volumeNumber: '12',
        author: 'Goscinny',
        collection: '',
        publisher: '',
        isbn: ''
      })
    ).toBe('Astérix · T12 · Goscinny');

    // Scan simple consulté sans action, puis passé en Wishlist -> 1 seule entrée mise à jour
    scanStore.recordRecentSearchHistory({
      source: 'simple',
      action: 'consulted',
      title: 'Blacksad T1',
      count: 1,
      bookId: 'bk_blacksad',
      isbn13: '9782205049657',
      coverUrl: null
    });
    expect(scanStore.recentSearchHistory).toHaveLength(1);
    expect(scanStore.recentSearchHistory[0].action).toBe('consulted');

    scanStore.recordRecentSearchHistory({
      source: 'simple',
      action: 'wish',
      title: 'Blacksad T1',
      count: 1,
      bookId: 'bk_blacksad',
      isbn13: '9782205049657',
      coverUrl: null
    });
    expect(scanStore.recentSearchHistory).toHaveLength(1);
    expect(scanStore.recentSearchHistory[0].action).toBe('wish');

    // Même recherche texte relancée deux fois de suite -> 1 seule entrée (remontée en tête)
    const query = {
      title: '',
      series: 'Lanfeust',
      volumeNumber: '',
      author: '',
      collection: '',
      publisher: '',
      isbn: ''
    };
    scanStore.recordRecentSearchHistory({
      source: 'search',
      action: 'consulted',
      title: 'Lanfeust',
      count: 8,
      bookId: null,
      searchQuery: query
    });
    scanStore.recordRecentSearchHistory({
      source: 'search',
      action: 'consulted',
      title: 'Lanfeust',
      count: 8,
      bookId: null,
      searchQuery: query
    });
    expect(scanStore.recentSearchHistory).toHaveLength(2);
    expect(scanStore.recentSearchHistory[0]).toMatchObject({
      source: 'search',
      action: 'consulted',
      title: 'Lanfeust',
      count: 8
    });
  });
});
