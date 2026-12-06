// src/client/stores/scan.store.ts
// Store Pinia persistant pour l'acquisition 5 onglets : Photo IA (serveur + historique 30j), Rafale (sélection persistante), Scan simple, Recherche textuelle et Importer.

import { defineStore } from 'pinia';
import { ref } from 'vue';
import { apiRequest } from '../api/client';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import { normalizeSeriesNumber } from '../../shared/bibliographic/text-normalize.util';
import type {
  BackgroundJobView,
  BookMainCategory,
  BookView,
  CatalogSearchSeriesDiscovery,
  JobCancelMode,
  OwnershipStatus,
  SeriesView
} from '../../shared/types/domain.types';
import { useJobsStore } from './jobs.store';
import { useLibraryStore } from './library.store';
import { useAuthStore } from './auth.store';

export type ScanTab = 'photo' | 'voice' | 'burst' | 'simple' | 'search' | 'import' | 'create';

export interface PhotoCoverOption {
  coverKey: string | null;
  coverUrl: string;
  label: string;
  isbn13?: string | null;
}

export interface PhotoCandidateOption {
  bookId?: string | null;
  isbn13: string;
  siblingIsbns?: string[];
  editionCount?: number;
  title: string;
  seriesName: string | null;
  volumeNumber: string | null;
  authors: string[];
  publisher: string | null;
  publishYear: string | null;
  coverUrl: string | null;
  coverOptions?: PhotoCoverOption[];
  isIntegral?: boolean;
  includedVolumes?: string[];
  source: string;
}

export interface PhotoItemEditedFields {
  title?: string | null;
  seriesName?: string | null;
  volumeNumber?: number | null;
  oneShot?: boolean;
  authors?: string[];
  scriptwriters?: string[];
  illustrators?: string[];
  colorists?: string[];
  publisher?: string | null;
  publishYear?: string | null;
  pageCount?: number | null;
  mainCategory?: BookMainCategory;
  genres?: string[];
}

export interface ScanCommitBanner {
  message: string;
  kind: 'owned' | 'wish';
  createdAt: number;
}

export interface PhotoJobItem {
  id: string;
  spineIndex?: number;
  totalSpines?: number;
  hint: {
    spineIndex?: number;
    tilt?: 'vertical' | 'lean_left' | 'lean_right' | 'horizontal';
    spineColor?: string;
    topX?: number;
    bottomX?: number;
    rawText?: string;
    title: string;
    series?: string;
    volumeNumber?: string;
    author?: string;
    publisher?: string;
    isbn?: string;
    confidence: 'high' | 'medium' | 'low';
  };
  status: 'identified' | 'doubt' | 'unresolved';
  options: PhotoCandidateOption[];
  fallbackCoverUrl?: string | null;
  selectedOptionIsbn13: string | null;
  selectedCoverKey?: string | null;
  selectedCoverUrl?: string | null;
  editedFields?: PhotoItemEditedFields | null;
  selected: boolean;
  ignored: boolean;
  alreadyStatus: OwnershipStatus;
  isIntegral: boolean;
  integralMode?: 'create_separate' | 'convert_self';
  includedVolumes: string[];
  committedBookId: string | null;
  committedAction?: 'owned' | 'wish' | null;
  approximateMatch?: boolean;
}

export interface PhotoJobResultPayload {
  mode: 'auto' | 'shelf' | 'cover';
  previewCoverKey: string | null;
  previewUrl: string | null;
  notifyOnComplete?: boolean;
  committedAt?: string | null;
  stoppedEarly?: boolean;
  cancelMode?: JobCancelMode;
  items: PhotoJobItem[];
}

export interface BurstScannedItem {
  isbn13: string;
  status: 'resolving' | 'found' | 'not_found';
  book: BookView | null;
  scannedAt: string;
}

export type RecentSearchHistorySource = 'burst' | 'simple' | 'search' | 'quick_check';
export type RecentSearchHistoryAction = 'consulted' | 'not_found' | 'owned' | 'wish';

export interface RecentSearchHistoryItem {
  id: string;
  source: RecentSearchHistorySource;
  action: RecentSearchHistoryAction;
  title: string;
  count: number;
  bookId?: string | null;
  isbn13?: string | null;
  searchQuery?: SearchFormFields | null;
  coverUrl?: string | null;
  createdAt: string;
}

const LEGACY_RECENT_HISTORY_STORAGE_KEY = 'biblio_recent_search_history_v1';
const RECENT_HISTORY_STORAGE_PREFIX = 'biblio_recent_search_history_v2:';
const RECENT_HISTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RECENT_HISTORY_MERGE_WINDOW_MS = 30 * 60 * 1000;

function normalizeSearchQueryFingerprint(query?: SearchFormFields | null): string | null {
  if (!query) return null;
  const parts = [
    query.title,
    query.series,
    query.volumeNumber,
    query.author,
    query.collection,
    query.publisher,
    query.isbn
  ].map((v) => (v ?? '').trim().toLowerCase());
  return parts.some(Boolean) ? parts.join('|') : null;
}

export function formatSearchQueryLabel(query: SearchFormFields): string {
  const parts: string[] = [];
  const title = query.title.trim();
  const series = query.series.trim();
  const vol = query.volumeNumber.trim();
  const author = query.author.trim();
  const collection = query.collection.trim();
  const publisher = query.publisher.trim();
  const isbn = query.isbn.trim();

  if (series) {
    parts.push(vol ? `${series} · T${vol}` : series);
  }
  if (title && title.toLowerCase() !== series.toLowerCase()) {
    parts.push(title);
  }
  if (!series && vol) {
    parts.push(`T${vol}`);
  }
  if (author) parts.push(author);
  if (collection) parts.push(collection);
  if (publisher) parts.push(publisher);
  if (isbn) parts.push(isbnUtil.normalizeToIsbn13(isbn) ?? isbn);
  return parts.join(' · ') || isbn || title || series;
}

function removeLegacyGlobalSearchHistory(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(LEGACY_RECENT_HISTORY_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function buildRecentHistoryStorageKey(userId?: string | null, libraryId?: string | null): string | null {
  const cleanUser = userId?.trim();
  const cleanLib = libraryId?.trim();
  if (!cleanUser || !cleanLib) return null;
  return `${RECENT_HISTORY_STORAGE_PREFIX}${cleanUser}:${cleanLib}`;
}

function loadRecentSearchHistory(storageKey: string | null): RecentSearchHistoryItem[] {
  removeLegacyGlobalSearchHistory();
  if (!storageKey || typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cutoff = Date.now() - RECENT_HISTORY_TTL_MS;
    return parsed.filter(
      (it): it is RecentSearchHistoryItem =>
        Boolean(it && typeof it.id === 'string' && typeof it.title === 'string' && Date.parse(it.createdAt) >= cutoff)
    );
  } catch {
    return [];
  }
}

function persistRecentSearchHistory(storageKey: string | null, items: RecentSearchHistoryItem[]): void {
  if (!storageKey || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(storageKey, JSON.stringify(items.slice(0, 100)));
  } catch {
    // ignore storage quota errors
  }
}

export interface ExternalSearchHit {
  isbn13: string;
  title: string;
  seriesName: string | null;
  volumeNumber: string | null;
  authors: string[];
  publisher: string | null;
  collectionName: string | null;
  publishYear: string | null;
  coverUrl: string | null;
  source: string;
  isIntegral?: boolean;
  includedVolumes?: string[];
  editionCount?: number;
}

export interface SearchFormFields {
  title: string;
  series: string;
  volumeNumber: string;
  author: string;
  collection: string;
  publisher: string;
  isbn: string;
}

export const useScanStore = defineStore('scan', () => {
  const activeTab = ref<ScanTab>('photo');

  // Mode Rafale persistant entre navigations (items + sélection cochée !)
  const burstItems = ref<BurstScannedItem[]>([]);
  const burstSelectedBookIds = ref<string[]>([]);

  // Historique commun 1 mois (Scan simple, Rafale, Recherche texte) strictement scopé par compte + foyer
  function resolveActiveHistoryKey(): string | null {
    const authStore = useAuthStore();
    return buildRecentHistoryStorageKey(authStore.profile?.user.id, authStore.profile?.library.id);
  }

  const recentSearchHistory = ref<RecentSearchHistoryItem[]>(loadRecentSearchHistory(resolveActiveHistoryKey()));

  function reloadRecentSearchHistoryForCurrentUser(): void {
    recentSearchHistory.value = loadRecentSearchHistory(resolveActiveHistoryKey());
  }

  function recordRecentSearchHistory(entry: Omit<RecentSearchHistoryItem, 'id' | 'createdAt'>): void {
    const storageKey = resolveActiveHistoryKey();
    if (!storageKey) return;
    const nowMs = Date.now();
    const cutoff = nowMs - RECENT_HISTORY_TTL_MS;
    const mergeCutoff = nowMs - RECENT_HISTORY_MERGE_WINDOW_MS;
    const current = loadRecentSearchHistory(storageKey);
    const pruned = current.filter((it) => Date.parse(it.createdAt) >= cutoff);

    const normalizedIsbn = entry.isbn13 ? isbnUtil.normalizeToIsbn13(entry.isbn13) ?? entry.isbn13.trim() : null;
    const incomingQueryFp = normalizeSearchQueryFingerprint(entry.searchQuery);
    const isPromotionAction = entry.action === 'owned' || entry.action === 'wish';

    // Déduplication intelligente (fenêtre 30 min) :
    // - Si un livre consulté/introuvable est ensuite ajouté en Collection/Wishlist, on met à jour l'entrée existante (zéro doublon).
    // - Si le même scan/recherche est re-déclenché avec le même statut récent, on le remonte en tête sans dupliquer.
    const deduplicated = pruned.filter((it) => {
      const itTime = Date.parse(it.createdAt);
      if (!Number.isFinite(itTime) || itTime < mergeCutoff) return true;
      if (it.source !== entry.source) return true;

      const sameBook = Boolean(entry.bookId && it.bookId && entry.bookId === it.bookId);
      const itIsbn = it.isbn13 ? isbnUtil.normalizeToIsbn13(it.isbn13) ?? it.isbn13.trim() : null;
      const sameIsbn = Boolean(normalizedIsbn && itIsbn && normalizedIsbn === itIsbn);
      const itQueryFp = normalizeSearchQueryFingerprint(it.searchQuery);
      const sameQuery = Boolean(incomingQueryFp && itQueryFp && incomingQueryFp === itQueryFp && !entry.bookId && !it.bookId);

      if (isPromotionAction) {
        if ((sameBook || sameIsbn) && (it.action === 'consulted' || it.action === 'not_found' || it.action === entry.action)) {
          return false;
        }
        return true;
      }

      if (entry.action === 'consulted' && (sameBook || sameIsbn) && it.action === 'not_found') {
        return false;
      }

      if ((sameBook || sameIsbn || sameQuery) && it.action === entry.action) {
        return false;
      }
      return true;
    });

    const next: RecentSearchHistoryItem = {
      ...entry,
      isbn13: normalizedIsbn,
      id: `rsh_${nowMs}_${Math.random().toString(36).slice(2, 7)}`,
      createdAt: new Date(nowMs).toISOString()
    };
    recentSearchHistory.value = [next, ...deduplicated].slice(0, 100);
    persistRecentSearchHistory(storageKey, recentSearchHistory.value);
  }

  function clearRecentSearchHistory(): void {
    const storageKey = resolveActiveHistoryKey();
    recentSearchHistory.value = [];
    persistRecentSearchHistory(storageKey, []);
  }

  // Recherche textuelle persistante (7 champs + résultats)
  const searchForm = ref<SearchFormFields>({
    title: '',
    series: '',
    volumeNumber: '',
    author: '',
    collection: '',
    publisher: '',
    isbn: ''
  });
  const searchLoading = ref(false);
  const hasSearched = ref(false);
  const searchSeries = ref<SeriesView[]>([]);
  const searchBooks = ref<BookView[]>([]);
  const searchExternalBooks = ref<ExternalSearchHit[]>([]);
  const searchSeriesDiscovery = ref<CatalogSearchSeriesDiscovery | null>(null);
  const searchSelectedSeriesOptionId = ref<string | null>(null);
  const searchSelectedVolumes = ref<string[]>([]);
  const searchCommitting = ref(false);

  // ==================== PHOTO IA (100 % SERVEUR) ====================

  async function submitPhotoJob(input: {
    mode?: 'auto' | 'shelf' | 'cover';
    imageDataUrl: string;
    mimeType: string;
    notifyOnComplete?: boolean;
  }): Promise<BackgroundJobView> {
    const res = await apiRequest<{
      ok: true;
      job: BackgroundJobView;
      quota: { monthKey: string; used: number; limit: number; remaining: number };
    }>('/api/jobs/photo', {
      method: 'POST',
      body: {
        mode: input.mode ?? 'auto',
        imageDataUrl: input.imageDataUrl,
        mimeType: input.mimeType,
        notifyOnComplete: Boolean(input.notifyOnComplete)
      },
      timeoutMs: 45000
    });

    const jobsStore = useJobsStore();
    jobsStore.upsertJob(res.job);

    const authStore = useAuthStore();
    if (authStore.profile) {
      authStore.profile = { ...authStore.profile, aiQuota: res.quota };
    }
    return res.job;
  }

  async function updatePhotoItem(
    jobId: string,
    itemId: string,
    patch: {
      selected?: boolean;
      ignored?: boolean;
      selectedOptionIsbn13?: string | null;
      selectedCoverKey?: string | null;
      selectedCoverUrl?: string | null;
      isIntegral?: boolean;
      integralMode?: 'create_separate' | 'convert_self';
      includedVolumes?: string[];
      chosenOption?: {
        isbn13: string;
        title: string;
        seriesName?: string | null;
        volumeNumber?: string | null;
        authors?: string[];
        publisher?: string | null;
        publishYear?: string | null;
        coverUrl?: string | null;
        source?: string;
        bookId?: string | null;
        isIntegral?: boolean;
        includedVolumes?: string[];
        siblingIsbns?: string[];
        editionCount?: number;
      };
      createdBook?: {
        bookId: string;
        title: string;
        ownershipStatus: 'owned' | 'wish';
        coverUrl?: string | null;
        primaryIsbn13?: string | null;
        seriesName?: string | null;
        volumeNumber?: number | null;
        authors?: string[];
      };
      editedFields?: PhotoItemEditedFields | null;
    }
  ): Promise<BackgroundJobView> {
    const res = await apiRequest<{ ok: true; job: BackgroundJobView }>(
      `/api/jobs/photo/${encodeURIComponent(jobId)}/items/${encodeURIComponent(itemId)}`,
      {
        method: 'PATCH',
        body: patch,
        timeoutMs: 25000
      }
    );
    useJobsStore().upsertJob(res.job);
    return res.job;
  }

  async function fetchPhotoItemCovers(
    jobId: string,
    itemId: string,
    options?: { isbn13?: string; refresh?: boolean }
  ): Promise<PhotoCoverOption[]> {
    const params = new URLSearchParams();
    if (options?.isbn13) params.set('isbn13', options.isbn13);
    if (options?.refresh) params.set('refresh', '1');
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await apiRequest<{ ok: true; covers: PhotoCoverOption[]; job: BackgroundJobView }>(
      `/api/jobs/photo/${encodeURIComponent(jobId)}/items/${encodeURIComponent(itemId)}/covers${qs}`,
      { timeoutMs: 30000 }
    );
    useJobsStore().upsertJob(res.job);
    return res.covers;
  }

  async function retryPhotoItemBnf(
    jobId: string,
    itemId: string,
    hints: {
      title?: string;
      series?: string;
      volumeNumber?: string;
      author?: string;
      publisher?: string;
      isbn?: string;
    }
  ): Promise<{ job: BackgroundJobView; item: PhotoJobItem }> {
    const res = await apiRequest<{ ok: true; job: BackgroundJobView; item: PhotoJobItem }>(
      `/api/jobs/photo/${encodeURIComponent(jobId)}/items/${encodeURIComponent(itemId)}/retry-bnf`,
      {
        method: 'POST',
        body: hints,
        timeoutMs: 45000
      }
    );
    useJobsStore().upsertJob(res.job);
    return { job: res.job, item: res.item };
  }

  async function retryPhotoJobFailed(jobId: string): Promise<BackgroundJobView> {
    const res = await apiRequest<{ ok: true; job: BackgroundJobView }>(
      `/api/jobs/photo/${encodeURIComponent(jobId)}/retry-failed`,
      { method: 'POST', timeoutMs: 45000 }
    );
    useJobsStore().upsertJob(res.job);
    return res.job;
  }

  async function retryPhotoJobOcr(jobId: string): Promise<BackgroundJobView> {
    const res = await apiRequest<{ ok: true; job: BackgroundJobView }>(
      `/api/jobs/photo/${encodeURIComponent(jobId)}/retry-ocr`,
      { method: 'POST', timeoutMs: 15000 }
    );
    useJobsStore().upsertJob(res.job, { allowRetryTransition: true });
    return res.job;
  }

  async function commitPhotoJob(
    jobId: string,
    targetStatus: 'owned' | 'wish',
    options?: { archiveAfterCommit?: boolean; itemIds?: string[] }
  ): Promise<{ committedCount: number; queued: boolean; targetCount: number; job: BackgroundJobView }> {
    const res = await apiRequest<{
      ok: true;
      committedCount: number;
      queued?: boolean;
      targetCount?: number;
      commitJob?: BackgroundJobView;
      job: BackgroundJobView;
    }>(`/api/jobs/photo/${encodeURIComponent(jobId)}/commit`, {
      method: 'POST',
      body: {
        targetStatus,
        itemIds: options?.itemIds,
        archiveAfterCommit: options?.archiveAfterCommit ?? true
      },
      timeoutMs: 30000
    });
    const jobsStore = useJobsStore();
    jobsStore.upsertJob(res.job);
    if (res.commitJob) {
      jobsStore.upsertJob(res.commitJob);
    }
    if (!res.queued) {
      await useLibraryStore().syncNow();
    }
    return {
      committedCount: res.committedCount,
      queued: Boolean(res.queued),
      targetCount: res.targetCount ?? res.committedCount,
      job: res.job
    };
  }

  async function archivePhotoJob(jobId: string): Promise<BackgroundJobView> {
    const res = await apiRequest<{ ok: true; job: BackgroundJobView }>(
      `/api/jobs/photo/${encodeURIComponent(jobId)}/archive`,
      { method: 'POST' }
    );
    useJobsStore().upsertJob(res.job);
    return res.job;
  }

  async function deletePhotoJob(jobId: string): Promise<void> {
    await apiRequest(`/api/jobs/photo/${encodeURIComponent(jobId)}`, { method: 'DELETE' });
    const jobsStore = useJobsStore();
    jobsStore.jobs = jobsStore.jobs.filter((j) => j.id !== jobId);
    jobsStore.photoHistory = jobsStore.photoHistory.filter((j) => j.id !== jobId);
  }

  // ==================== RAFALE (CODE-BARRES) ====================

  function captureBurstIsbn(rawIsbn: string): { status: 'added' | 'duplicate' | 'invalid'; isbn13: string } {
    const isbn13 = isbnUtil.normalizeToIsbn13(rawIsbn);
    if (!isbn13) return { status: 'invalid', isbn13: rawIsbn };

    if (burstItems.value.some((it) => it.isbn13 === isbn13)) {
      return { status: 'duplicate', isbn13 };
    }

    const entry: BurstScannedItem = {
      isbn13,
      status: 'resolving',
      book: null,
      scannedAt: new Date().toISOString()
    };
    burstItems.value.unshift(entry);
    void resolveBurstEntry(isbn13);
    return { status: 'added', isbn13 };
  }

  async function resolveBurstEntry(isbn13: string): Promise<void> {
    const libraryStore = useLibraryStore();
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const book = await libraryStore.resolveIsbnPreview(isbn13, 'barcode_burst');
        const target = burstItems.value.find((it) => it.isbn13 === isbn13);
        if (!target) return;
        if (book) {
          target.status = 'found';
          target.book = book;
          recordRecentSearchHistory({
            source: 'burst',
            action: 'consulted',
            title: book.title,
            count: 1,
            bookId: book.id,
            isbn13: book.primaryIsbn13 ?? isbn13,
            coverUrl: book.coverUrl ?? null
          });
        } else {
          target.status = 'not_found';
          recordRecentSearchHistory({
            source: 'burst',
            action: 'not_found',
            title: isbn13,
            count: 1,
            bookId: null,
            isbn13,
            coverUrl: null
          });
        }
        return;
      } catch {
        if (attempt === 1) {
          await new Promise((r) => setTimeout(r, 1200));
          continue;
        }
        const target = burstItems.value.find((it) => it.isbn13 === isbn13);
        if (target) {
          target.status = 'not_found';
          recordRecentSearchHistory({
            source: 'burst',
            action: 'not_found',
            title: isbn13,
            count: 1,
            bookId: null,
            isbn13,
            coverUrl: null
          });
        }
      }
    }
  }

  function toggleBurstBookSelection(bookId: string): void {
    const idx = burstSelectedBookIds.value.indexOf(bookId);
    if (idx >= 0) {
      burstSelectedBookIds.value = burstSelectedBookIds.value.filter((id) => id !== bookId);
    } else {
      burstSelectedBookIds.value = [...burstSelectedBookIds.value, bookId];
    }
  }

  function clearBurstSelection(): void {
    burstSelectedBookIds.value = [];
  }

  function resolveBurstEntryWithCreatedBook(isbn13: string, book: BookView): void {
    const clean = isbnUtil.normalizeToIsbn13(isbn13) ?? isbn13.trim();
    const target = burstItems.value.find((it) => it.isbn13 === clean || it.isbn13 === isbn13);
    if (target) {
      target.status = 'found';
      target.book = book;
    }
    recordRecentSearchHistory({
      source: 'burst',
      action: book.ownershipStatus === 'owned' || book.ownershipStatus === 'wish' ? book.ownershipStatus : 'consulted',
      title: book.title,
      count: 1,
      bookId: book.id,
      isbn13: book.primaryIsbn13 ?? clean,
      coverUrl: book.coverUrl ?? null
    });
  }

  function removeBurstItem(isbn13: string): void {
    const target = burstItems.value.find((it) => it.isbn13 === isbn13);
    if (target?.book) {
      burstSelectedBookIds.value = burstSelectedBookIds.value.filter((id) => id !== target.book!.id);
    }
    burstItems.value = burstItems.value.filter((it) => it.isbn13 !== isbn13);
  }

  function clearBurstItems(): void {
    burstItems.value = [];
    burstSelectedBookIds.value = [];
  }

  // ==================== RECHERCHE TEXTUELLE MULTI-CRITÈRES ====================

  async function runCatalogSearch(): Promise<void> {
    const f = searchForm.value;
    const hasAny = Object.values(f).some((v) => v.trim().length > 0);
    if (!hasAny) return;

    searchLoading.value = true;
    hasSearched.value = true;
    try {
      const res = await apiRequest<{
        ok: true;
        series: SeriesView[];
        books: BookView[];
        externalBooks: ExternalSearchHit[];
        seriesDiscovery?: CatalogSearchSeriesDiscovery | null;
      }>('/api/search/catalog', {
        method: 'POST',
        body: {
          title: f.title.trim() || undefined,
          series: f.series.trim() || undefined,
          volumeNumber: f.volumeNumber.trim() || undefined,
          author: f.author.trim() || undefined,
          collection: f.collection.trim() || undefined,
          publisher: f.publisher.trim() || undefined,
          isbn: f.isbn.trim() || undefined
        },
        timeoutMs: 45000
      });
      searchSeries.value = res.series;
      searchBooks.value = res.books;
      searchExternalBooks.value = res.externalBooks;
      searchSeriesDiscovery.value = res.seriesDiscovery ?? null;
      searchSelectedSeriesOptionId.value =
        res.seriesDiscovery?.selectedOptionId ?? res.seriesDiscovery?.options[0]?.id ?? null;
      searchSelectedVolumes.value = [...(res.seriesDiscovery?.preselectedVolumes ?? [])];

      const querySnapshot: SearchFormFields = {
        title: f.title.trim(),
        series: f.series.trim(),
        volumeNumber: f.volumeNumber.trim(),
        author: f.author.trim(),
        collection: f.collection.trim(),
        publisher: f.publisher.trim(),
        isbn: f.isbn.trim()
      };
      const cleanIsbn = querySnapshot.isbn ? isbnUtil.normalizeToIsbn13(querySnapshot.isbn) ?? querySnapshot.isbn : null;
      const totalResults =
        (res.seriesDiscovery?.options.length ?? 0) +
        res.series.length +
        res.books.length +
        res.externalBooks.length;

      if (
        res.books.length === 1 &&
        res.series.length === 0 &&
        res.externalBooks.length === 0 &&
        !(res.seriesDiscovery?.options.length)
      ) {
        const single = res.books[0];
        recordRecentSearchHistory({
          source: 'search',
          action: 'consulted',
          title: single.title,
          count: 1,
          bookId: single.id,
          isbn13: single.primaryIsbn13 ?? cleanIsbn,
          searchQuery: querySnapshot,
          coverUrl: single.coverUrl ?? null
        });
      } else {
        const firstCover =
          res.seriesDiscovery?.options[0]?.coverUrl ??
          res.books[0]?.coverUrl ??
          res.externalBooks[0]?.coverUrl ??
          null;
        recordRecentSearchHistory({
          source: 'search',
          action: totalResults > 0 ? 'consulted' : 'not_found',
          title: formatSearchQueryLabel(querySnapshot),
          count: totalResults,
          bookId: null,
          isbn13: cleanIsbn,
          searchQuery: querySnapshot,
          coverUrl: firstCover
        });
      }
    } finally {
      searchLoading.value = false;
    }
  }

  function selectSearchSeriesOption(optionId: string): void {
    const disc = searchSeriesDiscovery.value;
    if (!disc) return;
    const nextOption = disc.options.find((o) => o.id === optionId);
    if (!nextOption) return;

    const prevOption =
      disc.options.find((o) => o.id === searchSelectedSeriesOptionId.value) ?? disc.options[0] ?? null;
    const prevSelectedNorms = new Set<string>();
    const prevSelectedLabels = new Set(searchSelectedVolumes.value);
    for (const label of searchSelectedVolumes.value) {
      const prevVol = prevOption?.volumes.find((v) => v.volumeLabel === label);
      const norm = normalizeSeriesNumber(prevVol?.volumeNumber ?? label);
      if (norm) prevSelectedNorms.add(norm);
    }

    const mapped: string[] = [];
    for (const vol of nextOption.volumes) {
      const norm = normalizeSeriesNumber(vol.volumeNumber ?? vol.volumeLabel);
      if (prevSelectedLabels.has(vol.volumeLabel) || (norm && prevSelectedNorms.has(norm))) {
        mapped.push(vol.volumeLabel);
      }
    }

    searchSelectedSeriesOptionId.value = optionId;
    searchSelectedVolumes.value = mapped;
  }

  function setSearchSelectedVolumes(volumes: string[]): void {
    searchSelectedVolumes.value = [...volumes];
  }

  async function commitSearchSeriesSelection(targetStatus: 'owned' | 'wish'): Promise<{
    queued: boolean;
    committedCount: number;
    targetCount: number;
    unresolvedLabels: string[];
  }> {
    const disc = searchSeriesDiscovery.value;
    const activeOption =
      disc?.options.find((o) => o.id === searchSelectedSeriesOptionId.value) ?? disc?.options[0] ?? null;
    if (!activeOption || searchSelectedVolumes.value.length === 0) {
      return { queued: false, committedCount: 0, targetCount: 0, unresolvedLabels: [] };
    }

    const selectedSet = new Set(searchSelectedVolumes.value);
    const selectedVols = activeOption.volumes.filter((v) => selectedSet.has(v.volumeLabel));
    if (selectedVols.length === 0) {
      return { queued: false, committedCount: 0, targetCount: 0, unresolvedLabels: [] };
    }

    searchCommitting.value = true;
    try {
      const res = await apiRequest<{
        ok: true;
        queued: boolean;
        committedCount: number;
        targetCount: number;
        unresolvedLabels: string[];
        commitJob?: BackgroundJobView;
      }>('/api/search/series-commit', {
        method: 'POST',
        body: {
          seriesName: activeOption.canonicalName,
          authors: activeOption.authors.slice(0, 12),
          publisher: activeOption.publisher,
          collectionName: activeOption.collectionName,
          editionSignature: activeOption.editionSignature,
          mediaFamily: activeOption.mediaFamily,
          targetStatus,
          channel: 'text_search',
          volumes: selectedVols.map((v) => ({
            volumeNumber: v.volumeNumber,
            volumeLabel: v.volumeLabel,
            title: v.title,
            bookId: v.bookId,
            isbn13: v.isbn13
          }))
        },
        timeoutMs: 45000
      });

      if (res.commitJob) {
        useJobsStore().upsertJob(res.commitJob);
      }

      if (!res.queued) {
        const unresolvedSet = new Set(res.unresolvedLabels);
        for (const vol of activeOption.volumes) {
          if (selectedSet.has(vol.volumeLabel) && !unresolvedSet.has(vol.volumeLabel)) {
            vol.alreadyStatus = targetStatus;
          }
        }
        await useLibraryStore().syncNow();
      }

      return {
        queued: Boolean(res.queued),
        committedCount: res.committedCount,
        targetCount: res.targetCount,
        unresolvedLabels: res.unresolvedLabels ?? []
      };
    } finally {
      searchCommitting.value = false;
    }
  }

  function clearSearchForm(): void {
    searchForm.value = {
      title: '',
      series: '',
      volumeNumber: '',
      author: '',
      collection: '',
      publisher: '',
      isbn: ''
    };
    hasSearched.value = false;
    searchSeries.value = [];
    searchBooks.value = [];
    searchExternalBooks.value = [];
    searchSeriesDiscovery.value = null;
    searchSelectedSeriesOptionId.value = null;
    searchSelectedVolumes.value = [];
  }

  const lastCommitBanner = ref<ScanCommitBanner | null>(null);

  function setCommitBanner(message: string, kind: 'owned' | 'wish' = 'owned'): void {
    lastCommitBanner.value = { message, kind, createdAt: Date.now() };
  }

  function clearCommitBanner(): void {
    lastCommitBanner.value = null;
  }

  /** Réinitialise l'ensemble de l'état mémoire au changement de compte / déconnexion (zéro fuite cross-account). */
  function resetState(): void {
    activeTab.value = 'photo';
    burstItems.value = [];
    burstSelectedBookIds.value = [];
    recentSearchHistory.value = [];
    clearSearchForm();
    searchLoading.value = false;
    searchCommitting.value = false;
    lastCommitBanner.value = null;
  }

  return {
    activeTab,
    lastCommitBanner,
    setCommitBanner,
    clearCommitBanner,
    burstItems,
    burstSelectedBookIds,
    recentSearchHistory,
    reloadRecentSearchHistoryForCurrentUser,
    recordRecentSearchHistory,
    clearRecentSearchHistory,
    resetState,
    searchForm,
    searchLoading,
    hasSearched,
    searchSeries,
    searchBooks,
    searchExternalBooks,
    searchSeriesDiscovery,
    searchSelectedSeriesOptionId,
    searchSelectedVolumes,
    searchCommitting,
    submitPhotoJob,
    updatePhotoItem,
    fetchPhotoItemCovers,
    retryPhotoItemBnf,
    retryPhotoJobFailed,
    retryPhotoJobOcr,
    commitPhotoJob,
    archivePhotoJob,
    deletePhotoJob,
    captureBurstIsbn,
    resolveBurstEntryWithCreatedBook,
    toggleBurstBookSelection,
    clearBurstSelection,
    removeBurstItem,
    clearBurstItems,
    runCatalogSearch,
    selectSearchSeriesOption,
    setSearchSelectedVolumes,
    commitSearchSeriesSelection,
    clearSearchForm
  };
});
