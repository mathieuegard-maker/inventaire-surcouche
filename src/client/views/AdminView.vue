<!-- src/client/views/AdminView.vue -->
<!-- Administration V2.6 : KPIs cliquables, miniatures couvertures + PaginationBar (20/50/100) + BatchActionBar flottante,
     infobulles ? sur la maintenance, bannissement réversible (soft delete) et suppression de l'onglet temporaire Labo CSV. -->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import Sortable from 'sortablejs';
import {
  Activity,
  Ban,
  BarChart3,
  ChevronRight,
  Download,
  Edit3,
  GripVertical,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Tags,
  Trash2,
  UserCheck
} from '@lucide/vue';
import BaseModal from '../components/base/BaseModal.vue';
import HelpTooltip from '../components/base/HelpTooltip.vue';
import PaginationBar from '../components/base/PaginationBar.vue';
import AdminMessagesPanel from '../components/admin/AdminMessagesPanel.vue';
import AdminCollectivePanel from '../components/admin/AdminCollectivePanel.vue';
import BatchActionBar from '../components/books/BatchActionBar.vue';
import CreatorsFields, { mergeCreatorFields } from '../components/books/CreatorsFields.vue';
import GenresPicker from '../components/books/GenresPicker.vue';
import { apiRequest, ApiClientError } from '../api/client';
import { useAuthStore } from '../stores/auth.store';
import { useLibraryStore } from '../stores/library.store';
import { useUiStore } from '../stores/ui.store';
import { t } from '../../shared/locales';
import { APP_VERSION, APP_VERSION_LABEL } from '../../shared/version';
import {
  ADMIN_CATALOG_SORT_KEYS,
  BOOK_MAIN_CATEGORIES,
  type AdminCatalogSortKey,
  type AdminOverviewView,
  type AdminRecentActivityItem,
  type AdminUserView,
  type BookMainCategory
} from '../../shared/types/domain.types';

type AdminTab = 'stats' | 'messages' | 'catalog' | 'collectif' | 'users' | 'logs';
type AdminOverview = AdminOverviewView;
type AdminUserItem = AdminUserView;

interface AdminCatalogItem {
  id: string;
  title: string;
  seriesId: string | null;
  seriesName: string | null;
  volumeNumber: number | null;
  authors: string[];
  scriptwriters: string[];
  illustrators: string[];
  colorists: string[];
  publisher: string | null;
  publishYear: string | null;
  mainCategory: BookMainCategory;
  subgenres: string[];
  coverKey: string | null;
  coverUrl: string | null;
  lockedFields: string[];
  primaryIsbn13: string | null;
  householdsCount: number;
  createdAt: string;
  updatedAt: string;
}

interface AdminLogItem {
  id: number;
  trace_id: string;
  channel: string;
  stage: string;
  step: string;
  status: string;
  duration_ms: number | null;
  summary: string;
  payload_json: string | null;
  created_at: string;
}

const route = useRoute();
const router = useRouter();
const authStore = useAuthStore();
const libraryStore = useLibraryStore();
const uiStore = useUiStore();
const activeTab = ref<AdminTab>('stats');
const selectedMessageThreadId = ref<string | null>(null);
const liveMessageCounts = ref<{ openCount: number; unreadCount: number } | null>(null);
const liveCollectivePending = ref<number | null>(null);

const collectivePendingCount = computed(
  () => liveCollectivePending.value ?? overview.value?.pendingCollectiveProposalsCount ?? 0
);

const messagesBadgeCount = computed(() => {
  if (liveMessageCounts.value) {
    return liveMessageCounts.value.unreadCount > 0
      ? liveMessageCounts.value.unreadCount
      : liveMessageCounts.value.openCount;
  }
  const unread = overview.value?.unreadMessagesCount ?? 0;
  return unread > 0 ? unread : (overview.value?.openMessagesCount ?? 0);
});

const hasUnreadMessages = computed(() => {
  if (liveMessageCounts.value) return liveMessageCounts.value.unreadCount > 0;
  return (overview.value?.unreadMessagesCount ?? 0) > 0;
});

function parseAdminTab(raw: unknown): AdminTab | null {
  if (
    raw === 'stats' ||
    raw === 'messages' ||
    raw === 'catalog' ||
    raw === 'collectif' ||
    raw === 'users' ||
    raw === 'logs'
  ) {
    return raw;
  }
  return null;
}

function selectTab(tab: AdminTab): void {
  activeTab.value = tab;
  if (tab !== 'messages') {
    selectedMessageThreadId.value = null;
  }
  const nextQuery: Record<string, string> = {};
  if (tab !== 'stats') nextQuery.tab = tab;
  if (tab === 'messages' && selectedMessageThreadId.value) {
    nextQuery.thread = selectedMessageThreadId.value;
  }
  void router.replace({ path: '/admin', query: nextQuery });
}

function handleMessageThreadSelected(threadId: string | null): void {
  selectedMessageThreadId.value = threadId;
  if (activeTab.value !== 'messages') return;
  const nextQuery: Record<string, string> = { tab: 'messages' };
  if (threadId) nextQuery.thread = threadId;
  void router.replace({ path: '/admin', query: nextQuery });
}

function handleMessageCountsChanged(counts: { openCount: number; unreadCount: number; totalCount: number }): void {
  liveMessageCounts.value = { openCount: counts.openCount, unreadCount: counts.unreadCount };
  if (overview.value) {
    overview.value = {
      ...overview.value,
      openMessagesCount: counts.openCount,
      unreadMessagesCount: counts.unreadCount
    };
  }
}

// Version client vs serveur & mise à jour manuelle PWA
const serverVersion = ref<string | null>(null);
const checkingUpdate = ref(false);
const hasVersionMismatch = computed(
  () => Boolean(serverVersion.value && serverVersion.value !== APP_VERSION)
);

async function loadServerHealth(): Promise<void> {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) return;
    const data = (await res.json()) as { version?: string };
    if (typeof data.version === 'string' && data.version.trim()) {
      serverVersion.value = data.version.trim();
    }
  } catch {
    // ignore si hors-ligne
  }
}

async function handleCheckOrForceUpdate(): Promise<void> {
  if (checkingUpdate.value) return;
  checkingUpdate.value = true;
  try {
    await loadServerHealth();
    let activatedWaiting = false;

    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) {
        await reg.update().catch(() => {});
        const waiting = reg.waiting;
        if (waiting) {
          activatedWaiting = true;
          uiStore.pushToast(t('admin.updatingAppToast'), 'info');
          navigator.serviceWorker.addEventListener(
            'controllerchange',
            () => window.location.reload(),
            { once: true }
          );
          waiting.postMessage({ type: 'SKIP_WAITING' });
          window.setTimeout(() => window.location.reload(), 1200);
          return;
        }
      }
    }

    if (hasVersionMismatch.value) {
      uiStore.pushToast(t('admin.updatingAppToast'), 'info');
      window.location.reload();
      return;
    }

    if (!activatedWaiting) {
      uiStore.pushToast(t('admin.alreadyUpToDateToast', { version: APP_VERSION_LABEL }), 'success');
    }
  } finally {
    checkingUpdate.value = false;
  }
}

// ==================== OVERVIEW (KPIS CLIQUABLES & ACTIVITÉ AGRÉGÉE) ====================
const overview = ref<AdminOverview | null>(null);
const overviewLoading = ref(false);
const overviewDays = ref<7 | 30 | 90 | 365>(30);
const EVOLUTION_PERIODS: ReadonlyArray<7 | 30 | 90 | 365> = [7, 30, 90, 365];

async function loadOverview(days: 7 | 30 | 90 | 365 = overviewDays.value): Promise<void> {
  overviewDays.value = days;
  overviewLoading.value = true;
  try {
    const res = await apiRequest<{ ok: true; overview: AdminOverview }>(`/api/admin/overview?days=${days}`);
    overview.value = res.overview;
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    overviewLoading.value = false;
  }
}

function formatCoversMb(bytes: number): string {
  return (Math.max(0, bytes) / (1024 * 1024)).toFixed(1);
}

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
}

function formatDayMonth(isoDate: string): string {
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  return `${parts[2]}/${parts[1]}`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('fr-FR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  }).format(d);
}

function formatDuration(sec: number | null): string {
  if (sec === null || sec < 0) return '';
  if (sec < 60) return t('admin.recentActivityDurationSec', { sec });
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return t('admin.recentActivityDurationMin', { min, sec: rem });
}

function getActivityTypeLabel(type: AdminRecentActivityItem['type']): string {
  if (type === 'collection_import') return t('admin.recentActivityType_collection_import');
  if (type === 'photo_commit') return t('admin.recentActivityType_photo_commit');
  if (type === 'voice_commit') return t('admin.recentActivityType_voice_commit');
  return t('admin.recentActivityType_series_batch_commit');
}

function getActivityStatusLabel(status: AdminRecentActivityItem['status']): string {
  if (status === 'pending') return t('admin.recentActivityStatus_pending');
  if (status === 'running') return t('admin.recentActivityStatus_running');
  if (status === 'done') return t('admin.recentActivityStatus_done');
  return t('admin.recentActivityStatus_error');
}

function getEvolutionPeriodLabel(days: 7 | 30 | 90 | 365): string {
  if (days === 7) return t('admin.evolutionPeriod7');
  if (days === 90) return t('admin.evolutionPeriod90');
  if (days === 365) return t('admin.evolutionPeriod365');
  return t('admin.evolutionPeriod30');
}

const evolutionChart = computed(() => {
  const evo = overview.value?.catalogEvolution;
  if (!evo || evo.points.length === 0) return null;

  const points = evo.points;
  const width = 640;
  const height = 180;
  const padLeft = 10;
  const padRight = 10;
  const padTop = 14;
  const padBottom = 10;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const cumValues = points.map((p) => p.cumulativeCatalogBooks);
  const minCum = Math.min(evo.baselineCatalogBooks, ...cumValues);
  const maxCum = Math.max(minCum + 1, ...cumValues);
  const cumSpan = Math.max(1, maxCum - minCum);
  const maxDaily = Math.max(1, ...points.map((p) => p.newCatalogBooks));

  const stepX = points.length > 1 ? plotW / (points.length - 1) : plotW;
  const barWidth = Math.max(2, Math.min(18, (plotW / Math.max(1, points.length)) * 0.62));

  const coords = points.map((p, idx) => {
    const x = points.length > 1 ? padLeft + idx * stepX : padLeft + plotW / 2;
    const yCum = padTop + plotH - ((p.cumulativeCatalogBooks - minCum) / cumSpan) * plotH;
    const barH = p.newCatalogBooks > 0 ? Math.max(3, (p.newCatalogBooks / maxDaily) * (plotH * 0.55)) : 0;
    const yBar = padTop + plotH - barH;
    return {
      ...p,
      x: Number(x.toFixed(1)),
      yCum: Number(yCum.toFixed(1)),
      barX: Number((x - barWidth / 2).toFixed(1)),
      barY: Number(yBar.toFixed(1)),
      barW: Number(barWidth.toFixed(1)),
      barH: Number(barH.toFixed(1))
    };
  });

  const linePath = coords.map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x} ${c.yCum}`).join(' ');
  const baseY = padTop + plotH;
  const areaPath =
    coords.length > 1
      ? `${linePath} L ${coords[coords.length - 1].x} ${baseY} L ${coords[0].x} ${baseY} Z`
      : '';

  const deltaCatalog = points.reduce((acc, p) => acc + p.newCatalogBooks, 0);
  const deltaHouseholds = points.reduce((acc, p) => acc + p.newHouseholdAdditions, 0);
  const currentTotal = points[points.length - 1]?.cumulativeCatalogBooks ?? evo.baselineCatalogBooks;
  const midIdx = Math.floor(points.length / 2);

  return {
    width,
    height,
    baseY,
    coords,
    linePath,
    areaPath,
    minCum,
    maxCum,
    baseline: evo.baselineCatalogBooks,
    currentTotal,
    deltaCatalog,
    deltaHouseholds,
    days: evo.days,
    firstLabel: formatDayMonth(points[0].date),
    midLabel: formatDayMonth(points[midIdx].date),
    lastLabel: formatDayMonth(points[points.length - 1].date)
  };
});

function jumpFromKpi(target: 'users' | 'messages' | 'catalog_all' | 'catalog_no_cover' | 'logs'): void {
  if (target === 'users') {
    selectTab('users');
  } else if (target === 'messages') {
    selectTab('messages');
  } else if (target === 'logs') {
    selectTab('logs');
  } else if (target === 'catalog_no_cover') {
    catalogFilter.value = 'no_cover';
    catalogPage.value = 1;
    selectTab('catalog');
  } else {
    catalogFilter.value = 'all';
    catalogPage.value = 1;
    selectTab('catalog');
  }
}

// ==================== CATALOGUE MAÎTRE ====================
const catalogItems = ref<AdminCatalogItem[]>([]);
const catalogTotal = ref(0);
const catalogPage = ref(1);
const catalogPageSize = ref(20);
const catalogSearch = ref('');
const catalogFilter = ref<'all' | 'no_cover' | 'no_series'>('all');
const catalogCategory = ref('');
const catalogSort = ref<AdminCatalogSortKey>('updated_desc');
const catalogLoading = ref(false);
const selectedBookIds = ref<string[]>([]);

function getCatalogSortLabel(sort: AdminCatalogSortKey): string {
  switch (sort) {
    case 'created_desc':
      return t('admin.catalogSort_created_desc');
    case 'created_asc':
      return t('admin.catalogSort_created_asc');
    case 'publish_year_desc':
      return t('admin.catalogSort_publish_year_desc');
    case 'publish_year_asc':
      return t('admin.catalogSort_publish_year_asc');
    case 'category_asc':
      return t('admin.catalogSort_category_asc');
    case 'title_asc':
      return t('admin.catalogSort_title_asc');
    case 'title_desc':
      return t('admin.catalogSort_title_desc');
    case 'series_asc':
      return t('admin.catalogSort_series_asc');
    case 'households_desc':
      return t('admin.catalogSort_households_desc');
    case 'updated_desc':
    default:
      return t('admin.catalogSort_updated_desc');
  }
}

const catalogTotalPages = computed(() => Math.max(1, Math.ceil(catalogTotal.value / catalogPageSize.value)));

async function loadCatalog(): Promise<void> {
  catalogLoading.value = true;
  try {
    const params = new URLSearchParams();
    params.set('page', String(catalogPage.value));
    params.set('pageSize', String(catalogPageSize.value));
    params.set('filter', catalogFilter.value);
    params.set('sort', catalogSort.value);
    if (catalogSearch.value.trim()) params.set('search', catalogSearch.value.trim());
    if (catalogCategory.value) params.set('category', catalogCategory.value);
    const res = await apiRequest<{
      ok: true;
      total: number;
      page: number;
      pageSize: number;
      items: AdminCatalogItem[];
    }>(`/api/admin/catalog?${params.toString()}`);
    catalogItems.value = res.items;
    catalogTotal.value = res.total;
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    catalogLoading.value = false;
  }
}

function toggleSelectBook(bookId: string): void {
  if (selectedBookIds.value.includes(bookId)) {
    selectedBookIds.value = selectedBookIds.value.filter((id) => id !== bookId);
  } else {
    selectedBookIds.value = [...selectedBookIds.value, bookId];
  }
}

function toggleSelectAllCatalog(): void {
  if (selectedBookIds.value.length === catalogItems.value.length && catalogItems.value.length > 0) {
    selectedBookIds.value = [];
  } else {
    selectedBookIds.value = catalogItems.value.map((b) => b.id);
  }
}

// ==================== GENRES PAR DÉFAUT GLOBAUX (ADMIN) ====================
const globalDefaultGenres = ref<string[]>([]);
const newGlobalGenreInput = ref('');
const globalGenresBusy = ref(false);
const adminGenresListRef = ref<HTMLElement | null>(null);
let adminGenresSortable: Sortable | null = null;

function destroyAdminGenresSortable(): void {
  if (adminGenresSortable) {
    adminGenresSortable.destroy();
    adminGenresSortable = null;
  }
}

function initAdminGenresSortable(): void {
  destroyAdminGenresSortable();
  if (activeTab.value !== 'catalog' || !adminGenresListRef.value) return;
  adminGenresSortable = Sortable.create(adminGenresListRef.value, {
    animation: 180,
    delay: 180,
    delayOnTouchOnly: true,
    touchStartThreshold: 6,
    forceFallback: true,
    fallbackOnBody: true,
    fallbackTolerance: 4,
    swapThreshold: 0.65,
    filter: '.ds-chip__remove',
    preventOnFilter: false,
    onEnd: (evt) => {
      const oldIdx = evt.oldIndex;
      const newIdx = evt.newIndex;
      if (oldIdx === undefined || newIdx === undefined || oldIdx === newIdx) return;
      const next = [...globalDefaultGenres.value];
      if (oldIdx < 0 || oldIdx >= next.length || newIdx < 0 || newIdx >= next.length) return;
      const [moved] = next.splice(oldIdx, 1);
      next.splice(newIdx, 0, moved);
      void persistGlobalDefaultGenres(next);
    }
  });
}

async function loadGlobalDefaultGenres(): Promise<void> {
  try {
    const res = await apiRequest<{ ok: true; defaultGenres: string[] }>('/api/admin/default-genres');
    globalDefaultGenres.value = res.defaultGenres;
    await nextTick();
    initAdminGenresSortable();
  } catch {
    // non bloquant
  }
}

async function persistGlobalDefaultGenres(next: string[]): Promise<void> {
  if (next.length === 0) return;
  globalDefaultGenres.value = next;
  globalGenresBusy.value = true;
  try {
    const res = await apiRequest<{ ok: true; defaultGenres: string[] }>('/api/admin/default-genres', {
      method: 'PUT',
      body: { genres: next }
    });
    globalDefaultGenres.value = res.defaultGenres;
    uiStore.pushToast(t('admin.defaultGenresSavedToast'), 'success');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
    await loadGlobalDefaultGenres();
  } finally {
    globalGenresBusy.value = false;
  }
}

async function handleAddGlobalGenre(): Promise<void> {
  const clean = newGlobalGenreInput.value.trim();
  if (!clean) return;
  if (globalDefaultGenres.value.some((g) => g.toLowerCase() === clean.toLowerCase())) {
    newGlobalGenreInput.value = '';
    return;
  }
  newGlobalGenreInput.value = '';
  await persistGlobalDefaultGenres([...globalDefaultGenres.value, clean]);
}

async function handleRemoveGlobalGenre(genre: string): Promise<void> {
  const next = globalDefaultGenres.value.filter((g) => g.toLowerCase() !== genre.toLowerCase());
  if (next.length === 0) return;
  await persistGlobalDefaultGenres(next);
}

async function handleResetGlobalGenres(): Promise<void> {
  globalGenresBusy.value = true;
  try {
    const res = await apiRequest<{ ok: true; defaultGenres: string[] }>('/api/admin/default-genres/reset', {
      method: 'POST'
    });
    globalDefaultGenres.value = res.defaultGenres;
    uiStore.pushToast(t('admin.defaultGenresResetToast'), 'success');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    globalGenresBusy.value = false;
  }
}

// Bulk Edit Modal (Couche 2 locked_fields)
const bulkModalOpen = ref(false);
const bulkSaving = ref(false);
const bulkTargetIds = ref<string[]>([]);

const bulkForm = reactive({
  enableTitle: false,
  title: '',
  enableAuthors: false,
  authors: '',
  scriptwriters: '',
  illustrators: '',
  colorists: '',
  enableSeriesName: false,
  seriesName: '',
  enableVolumeNumber: false,
  volumeNumber: '',
  enablePublisher: false,
  publisher: '',
  enablePublishYear: false,
  publishYear: '',
  enableMainCategory: false,
  mainCategory: 'BD' as BookMainCategory,
  enableSubgenres: false,
  subgenres: [] as string[]
});

function openBulkModal(ids: string[], prefill?: AdminCatalogItem): void {
  bulkTargetIds.value = [...ids];
  bulkForm.enableTitle = Boolean(prefill);
  bulkForm.title = prefill?.title ?? '';
  bulkForm.enableAuthors = false;
  bulkForm.authors = prefill ? prefill.authors.join(', ') : '';
  bulkForm.scriptwriters = prefill ? (prefill.scriptwriters ?? []).join(', ') : '';
  bulkForm.illustrators = prefill ? (prefill.illustrators ?? []).join(', ') : '';
  bulkForm.colorists = prefill ? (prefill.colorists ?? []).join(', ') : '';
  bulkForm.enableSeriesName = false;
  bulkForm.seriesName = prefill?.seriesName ?? '';
  bulkForm.enableVolumeNumber = false;
  bulkForm.volumeNumber =
    prefill?.volumeNumber !== null && prefill?.volumeNumber !== undefined ? String(prefill.volumeNumber) : '';
  bulkForm.enablePublisher = false;
  bulkForm.publisher = prefill?.publisher ?? '';
  bulkForm.enablePublishYear = false;
  bulkForm.publishYear = prefill?.publishYear ?? '';
  bulkForm.enableMainCategory = false;
  bulkForm.mainCategory = prefill?.mainCategory ?? 'BD';
  bulkForm.enableSubgenres = false;
  bulkForm.subgenres = prefill ? [...prefill.subgenres] : [];
  if (globalDefaultGenres.value.length === 0) {
    void loadGlobalDefaultGenres();
  }
  bulkModalOpen.value = true;
}

async function submitBulkEdit(): Promise<void> {
  if (bulkTargetIds.value.length === 0) return;
  const patch: Record<string, unknown> = {};
  if (bulkForm.enableTitle && bulkForm.title.trim()) patch.title = bulkForm.title.trim();
  if (bulkForm.enableAuthors) {
    const mergedCreators = mergeCreatorFields({
      authorsText: bulkForm.authors,
      scriptwritersText: bulkForm.scriptwriters,
      illustratorsText: bulkForm.illustrators,
      coloristsText: bulkForm.colorists
    });
    patch.authors = mergedCreators.authors;
    patch.scriptwriters = mergedCreators.scriptwriters;
    patch.illustrators = mergedCreators.illustrators;
    patch.colorists = mergedCreators.colorists;
  }
  if (bulkForm.enableSeriesName) patch.seriesName = bulkForm.seriesName.trim() || null;
  if (bulkForm.enableVolumeNumber) {
    const parsed = bulkForm.volumeNumber.trim() === '' ? null : Number(bulkForm.volumeNumber);
    patch.volumeNumber = parsed !== null && Number.isFinite(parsed) ? parsed : null;
  }
  if (bulkForm.enablePublisher) patch.publisher = bulkForm.publisher.trim() || null;
  if (bulkForm.enablePublishYear) patch.publishYear = bulkForm.publishYear.trim() || null;
  if (bulkForm.enableMainCategory) patch.mainCategory = bulkForm.mainCategory;
  if (bulkForm.enableSubgenres) patch.subgenres = [...bulkForm.subgenres];

  if (Object.keys(patch).length === 0) {
    bulkModalOpen.value = false;
    return;
  }

  bulkSaving.value = true;
  try {
    const res = await apiRequest<{ ok: true; updatedCount: number }>('/api/admin/catalog/bulk', {
      method: 'PATCH',
      body: { bookIds: bulkTargetIds.value, patch }
    });
    bulkModalOpen.value = false;
    selectedBookIds.value = [];
    uiStore.pushToast(t('admin.bulkSavedToast', { count: res.updatedCount }), 'success');
    await loadCatalog();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    bulkSaving.value = false;
  }
}

// Suppression définitive Catalogue Maître (unitaire ou lot)
const deleteModalOpen = ref(false);
const deleteTargetIds = ref<string[]>([]);
const deleteTargetHouseholdsCount = ref(0);
const deletingBooks = ref(false);

function openDeleteModal(ids: string[]): void {
  if (ids.length === 0) return;
  deleteTargetIds.value = [...ids];
  const byId = new Map(catalogItems.value.map((it) => [it.id, it]));
  deleteTargetHouseholdsCount.value = ids.reduce((acc, id) => acc + (byId.get(id)?.householdsCount ?? 0), 0);
  deleteModalOpen.value = true;
}

async function confirmDeleteBooks(): Promise<void> {
  if (deleteTargetIds.value.length === 0) return;
  deletingBooks.value = true;
  try {
    const res = await apiRequest<{
      ok: true;
      deletedBooksCount: number;
      deletedSeriesCount: number;
      deletedFranchisesCount: number;
    }>('/api/admin/catalog/delete', {
      method: 'POST',
      body: { bookIds: deleteTargetIds.value }
    });
    deleteModalOpen.value = false;
    const removedSet = new Set(deleteTargetIds.value);
    selectedBookIds.value = selectedBookIds.value.filter((id) => !removedSet.has(id));
    deleteTargetIds.value = [];
    uiStore.pushToast(t('admin.bulkDeletedToast', { count: res.deletedBooksCount }), 'success');
    await Promise.all([loadCatalog(), loadOverview(), libraryStore.syncNow({ forceFullPull: true })]);
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    deletingBooks.value = false;
  }
}

// ==================== COMPTES & MAINTENANCE ====================
const users = ref<AdminUserItem[]>([]);
const usersLoading = ref(false);
const maintenanceBusy = ref(false);
const banConfirmUser = ref<AdminUserItem | null>(null);
const banBusy = ref(false);

async function loadUsers(): Promise<void> {
  usersLoading.value = true;
  try {
    const res = await apiRequest<{ ok: true; users: AdminUserItem[] }>('/api/admin/users');
    users.value = res.users;
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    usersLoading.value = false;
  }
}

async function handleResetAiQuota(userId: string): Promise<void> {
  try {
    await apiRequest(`/api/admin/users/${encodeURIComponent(userId)}/reset-ai-quota`, { method: 'POST' });
    uiStore.pushToast(t('admin.quotaResetToast'), 'success');
    await loadUsers();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  }
}

async function confirmBanUser(): Promise<void> {
  if (!banConfirmUser.value) return;
  banBusy.value = true;
  const target = banConfirmUser.value;
  try {
    await apiRequest(`/api/admin/users/${encodeURIComponent(target.id)}/ban`, { method: 'POST' });
    banConfirmUser.value = null;
    uiStore.pushToast(t('admin.userBannedToast', { name: target.username }), 'info');
    await loadUsers();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    banBusy.value = false;
  }
}

async function handleUnbanUser(user: AdminUserItem): Promise<void> {
  banBusy.value = true;
  try {
    await apiRequest(`/api/admin/users/${encodeURIComponent(user.id)}/unban`, { method: 'POST' });
    uiStore.pushToast(t('admin.userUnbannedToast', { name: user.username }), 'success');
    await loadUsers();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    banBusy.value = false;
  }
}

async function runMaintenance(
  task:
    | 'release_sweep'
    | 'purge_orphan_covers'
    | 'purge_logs'
    | 'backfill_creator_roles'
    | 'manual_book_matches'
): Promise<void> {
  maintenanceBusy.value = true;
  try {
    const res = await apiRequest<{
      ok: true;
      result?: {
        updatedBooks?: number;
        checkedCount?: number;
        foundCount?: number;
        after?: { withColorists?: number; withIllustrators?: number };
      };
    }>(`/api/admin/maintenance/${task}`, {
      method: 'POST',
      timeoutMs: task === 'backfill_creator_roles' || task === 'manual_book_matches' ? 180000 : 45000
    });
    if (task === 'backfill_creator_roles' && res.result) {
      uiStore.pushToast(
        t('admin.backfillRolesDoneToast', {
          updated: res.result.updatedBooks ?? 0,
          colorists: res.result.after?.withColorists ?? 0,
          illustrators: res.result.after?.withIllustrators ?? 0
        }),
        'success'
      );
    } else if (task === 'manual_book_matches' && res.result) {
      uiStore.pushToast(
        t('admin.manualMatchesDoneToast', {
          checked: res.result.checkedCount ?? 0,
          found: res.result.foundCount ?? 0
        }),
        'success'
      );
      void libraryStore.fetchManualMatches({ autoOpenIfPending: false });
    } else {
      uiStore.pushToast(t('admin.maintenanceDoneToast'), 'success');
      if (task === 'release_sweep') {
        void libraryStore.fetchManualMatches({ autoOpenIfPending: false });
      }
    }
    await loadOverview();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    maintenanceBusy.value = false;
  }
}

// ==================== LOGS PIPELINE ====================
const logs = ref<AdminLogItem[]>([]);
const logsLoading = ref(false);
const logChannel = ref('');
const logStage = ref('');
const logStatus = ref('');
const logQuery = ref('');

async function loadLogs(): Promise<void> {
  logsLoading.value = true;
  try {
    const params = new URLSearchParams();
    if (logChannel.value.trim()) params.set('channel', logChannel.value.trim());
    if (logStage.value.trim()) params.set('stage', logStage.value.trim());
    if (logStatus.value.trim()) params.set('status', logStatus.value.trim());
    if (logQuery.value.trim()) params.set('query', logQuery.value.trim());
    const res = await apiRequest<{ ok: true; logs: AdminLogItem[] }>(`/api/admin/logs?${params.toString()}`);
    logs.value = res.logs;
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    logsLoading.value = false;
  }
}

function exportLogsJson(): void {
  const blob = new Blob([JSON.stringify(logs.value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `pipeline-logs-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function handlePurgeLogs(): Promise<void> {
  try {
    const res = await apiRequest<{ ok: true; purgedCount: number }>('/api/admin/logs?days=30', {
      method: 'DELETE'
    });
    uiStore.pushToast(t('admin.logsPurgedToast', { count: res.purgedCount }), 'info');
    await loadLogs();
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  }
}

function syncTabFromRouteQuery(): void {
  const queryTab = parseAdminTab(route.query.tab);
  const queryThread = typeof route.query.thread === 'string' && route.query.thread.trim() ? route.query.thread.trim() : null;
  if (queryThread) {
    selectedMessageThreadId.value = queryThread;
    activeTab.value = 'messages';
    return;
  }
  if (queryTab) {
    activeTab.value = queryTab;
  }
}

watch(
  () => [route.query.tab, route.query.thread],
  () => {
    syncTabFromRouteQuery();
  }
);

watch(activeTab, (tab) => {
  if (tab === 'stats') void loadOverview();
  else if (tab === 'catalog') {
    void loadCatalog();
    void loadGlobalDefaultGenres();
  } else if (tab === 'users') void loadUsers();
  else if (tab === 'logs') void loadLogs();
  if (tab !== 'catalog') destroyAdminGenresSortable();
});

onBeforeUnmount(() => {
  destroyAdminGenresSortable();
});

onMounted(() => {
  syncTabFromRouteQuery();
  void loadOverview();
  void loadServerHealth();
});
</script>

<template>
  <section class="ds-stack">
    <div class="ds-page-head">
      <h1>{{ t('admin.title') }}</h1>
      <div class="ds-row">
        <span
          class="ds-badge"
          :class="hasVersionMismatch ? 'admin-version-badge--outdated' : 'ds-badge--accent'"
        >
          {{
            hasVersionMismatch && serverVersion
              ? t('admin.versionMismatchBadge', { client: APP_VERSION_LABEL, server: `v${serverVersion}` })
              : t('admin.versionBadge', { version: APP_VERSION_LABEL })
          }}
        </span>
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :class="{ 'ds-btn--primary': hasVersionMismatch }"
          :disabled="checkingUpdate"
          @click="handleCheckOrForceUpdate"
        >
          <RefreshCw :size="14" aria-hidden="true" />
          {{
            checkingUpdate
              ? t('app.loading')
              : hasVersionMismatch
                ? t('admin.forceUpdateBtn')
                : t('admin.checkUpdateBtn')
          }}
        </button>
      </div>
    </div>

    <div class="admin-tabs-grid" role="tablist">
      <button
        type="button"
        role="tab"
        class="admin-tab-btn"
        :class="{ 'admin-tab-btn--active': activeTab === 'stats' }"
        :aria-selected="activeTab === 'stats'"
        @click="selectTab('stats')"
      >
        {{ t('admin.tabStats') }}
      </button>
      <button
        type="button"
        role="tab"
        class="admin-tab-btn"
        :class="{ 'admin-tab-btn--active': activeTab === 'messages' }"
        :aria-selected="activeTab === 'messages'"
        @click="selectTab('messages')"
      >
        <span>{{ t('admin.tabMessages') }}</span>
        <span
          v-if="messagesBadgeCount > 0"
          class="admin-tab-badge"
          :class="{ 'admin-tab-badge--unread': hasUnreadMessages }"
        >
          {{ messagesBadgeCount }}
        </span>
      </button>
      <button
        type="button"
        role="tab"
        class="admin-tab-btn"
        :class="{ 'admin-tab-btn--active': activeTab === 'catalog' }"
        :aria-selected="activeTab === 'catalog'"
        @click="selectTab('catalog')"
      >
        {{ t('admin.tabCatalog') }}
      </button>
      <button
        type="button"
        role="tab"
        class="admin-tab-btn"
        :class="{ 'admin-tab-btn--active': activeTab === 'collectif' }"
        :aria-selected="activeTab === 'collectif'"
        @click="selectTab('collectif')"
      >
        <span>{{ t('admin.tabCollective') }}</span>
        <span
          v-if="collectivePendingCount > 0"
          class="admin-tab-badge admin-tab-badge--unread"
        >
          {{ collectivePendingCount }}
        </span>
      </button>
      <button
        type="button"
        role="tab"
        class="admin-tab-btn"
        :class="{ 'admin-tab-btn--active': activeTab === 'users' }"
        :aria-selected="activeTab === 'users'"
        @click="selectTab('users')"
      >
        {{ t('admin.tabUsers') }}
      </button>
      <button
        type="button"
        role="tab"
        class="admin-tab-btn"
        :class="{ 'admin-tab-btn--active': activeTab === 'logs' }"
        :aria-selected="activeTab === 'logs'"
        @click="selectTab('logs')"
      >
        {{ t('admin.tabLogs') }}
      </button>
    </div>

    <!-- ==================== ONGLET MESSAGES SUPPORT ==================== -->
    <AdminMessagesPanel
      v-if="activeTab === 'messages'"
      :initial-thread-id="selectedMessageThreadId"
      @counts-changed="handleMessageCountsChanged"
      @thread-selected="handleMessageThreadSelected"
    />

    <!-- ==================== ONGLET INTELLIGENCE COLLECTIVE (COUCHE 1.5) ==================== -->
    <AdminCollectivePanel
      v-if="activeTab === 'collectif'"
      @pending-changed="(cnt) => (liveCollectivePending = cnt)"
    />

    <!-- ==================== ONGLET 1 : STATISTIQUES, ACTIVITÉ & CRON ==================== -->
    <div v-if="activeTab === 'stats'" class="ds-stack">
      <div class="ds-row ds-row--between admin-stats-toolbar">
        <div class="ds-row">
          <span v-if="overview && overview.activeImportsCount > 0" class="ds-badge admin-status-badge--running">
            {{ t('admin.overviewActiveImportsBadge', { count: overview.activeImportsCount }) }}
          </span>
          <span class="ds-text-muted admin-privacy-note">{{ t('admin.activityPrivacyHint') }}</span>
        </div>
        <button
          type="button"
          class="ds-btn ds-btn--sm"
          :disabled="overviewLoading"
          @click="loadOverview(overviewDays)"
        >
          <RefreshCw :size="14" aria-hidden="true" />
          {{ overviewLoading ? t('app.loading') : t('admin.overviewRefreshBtn') }}
        </button>
      </div>

      <p v-if="overviewLoading && !overview" class="ds-card ds-text-muted">{{ t('app.loading') }}</p>
      <template v-else-if="overview">
        <div class="admin-kpi-grid">
          <button type="button" class="ds-card admin-kpi admin-kpi--clickable" @click="jumpFromKpi('users')">
            <span class="admin-kpi__head">
              <span class="ds-text-muted">{{ t('admin.overviewUsers') }}</span>
              <ChevronRight :size="15" class="admin-kpi__arrow" aria-hidden="true" />
            </span>
            <strong>{{ overview.usersCount }}</strong>
            <span v-if="overview.rollingActivity.newUsers30d > 0" class="admin-kpi__sub">
              {{ t('admin.overviewUsersDeltaSub', { count: overview.rollingActivity.newUsers30d }) }}
            </span>
          </button>

          <button type="button" class="ds-card admin-kpi admin-kpi--clickable" @click="jumpFromKpi('users')">
            <span class="admin-kpi__head">
              <span class="ds-text-muted">{{ t('admin.overviewLibraries') }}</span>
              <ChevronRight :size="15" class="admin-kpi__arrow" aria-hidden="true" />
            </span>
            <strong>{{ overview.librariesCount }}</strong>
            <span class="admin-kpi__sub">
              {{
                t('admin.pulseActiveLibrariesSub', {
                  d7: overview.rollingActivity.activeLibraries7d,
                  d30: overview.rollingActivity.activeLibraries30d
                })
              }}
            </span>
          </button>

          <button type="button" class="ds-card admin-kpi admin-kpi--clickable" @click="jumpFromKpi('catalog_all')">
            <span class="admin-kpi__head">
              <span class="ds-text-muted">{{ t('admin.overviewBooks') }}</span>
              <ChevronRight :size="15" class="admin-kpi__arrow" aria-hidden="true" />
            </span>
            <strong>{{ overview.booksCount }}</strong>
            <span class="admin-kpi__sub">
              {{ t('admin.overviewBooksDeltaSub', { count: overview.rollingActivity.newCatalogBooks7d }) }}
            </span>
          </button>

          <button type="button" class="ds-card admin-kpi admin-kpi--clickable" @click="jumpFromKpi('catalog_all')">
            <span class="admin-kpi__head">
              <span class="ds-text-muted">{{ t('admin.overviewEditions') }}</span>
              <ChevronRight :size="15" class="admin-kpi__arrow" aria-hidden="true" />
            </span>
            <strong>{{ overview.editionsCount }}</strong>
          </button>

          <button type="button" class="ds-card admin-kpi admin-kpi--clickable" @click="jumpFromKpi('catalog_all')">
            <span class="admin-kpi__head">
              <span class="ds-text-muted">{{ t('admin.overviewSeries') }}</span>
              <ChevronRight :size="15" class="admin-kpi__arrow" aria-hidden="true" />
            </span>
            <strong>{{ overview.seriesCount }}</strong>
          </button>

          <button type="button" class="ds-card admin-kpi admin-kpi--clickable" @click="jumpFromKpi('catalog_no_cover')">
            <span class="admin-kpi__head">
              <span class="ds-text-muted">{{ t('admin.overviewCovers') }}</span>
              <ChevronRight :size="15" class="admin-kpi__arrow" aria-hidden="true" />
            </span>
            <strong>{{ overview.coversCount }}</strong>
            <span class="admin-kpi__sub">
              {{
                t('admin.overviewCoversWeightSub', {
                  mb: formatCoversMb(overview.coversTotalBytes),
                  pct: overview.catalogHealth.coverCoveragePct
                })
              }}
            </span>
          </button>

          <button type="button" class="ds-card admin-kpi admin-kpi--clickable" @click="jumpFromKpi('messages')">
            <span class="admin-kpi__head">
              <span class="ds-text-muted">{{ t('admin.overviewMessages') }}</span>
              <ChevronRight :size="15" class="admin-kpi__arrow" aria-hidden="true" />
            </span>
            <strong>{{ overview.openMessagesCount ?? 0 }}</strong>
            <span class="admin-kpi__sub">
              {{
                (overview.unreadMessagesCount ?? 0) > 0
                  ? t('admin.overviewMessagesUnreadSub', { count: overview.unreadMessagesCount ?? 0 })
                  : t('admin.overviewMessagesOpenSub', { count: overview.openMessagesCount ?? 0 })
              }}
            </span>
          </button>

          <button type="button" class="ds-card admin-kpi admin-kpi--clickable" @click="jumpFromKpi('logs')">
            <span class="admin-kpi__head">
              <span class="ds-text-muted">{{ t('admin.overviewLogs') }}</span>
              <ChevronRight :size="15" class="admin-kpi__arrow" aria-hidden="true" />
            </span>
            <strong>{{ overview.logsCount }}</strong>
          </button>
        </div>

        <!-- Budget IA mensuel global (coupe-circuit FinOps serveur) -->
        <div v-if="overview.aiGlobalBudget" class="ds-card ds-stack">
          <div class="ds-row">
            <Activity :size="18" class="admin-section-icon" aria-hidden="true" />
            <h2>{{ t('admin.aiBudgetTitle', { month: overview.aiGlobalBudget.monthKey }) }}</h2>
          </div>

          <div class="admin-cat-list">
            <div class="admin-cat-row">
              <div class="ds-row ds-row--between admin-cat-row__head">
                <strong>{{ t('admin.aiBudgetCallsLabel') }}</strong>
                <span class="ds-text-muted">
                  {{
                    overview.aiGlobalBudget.aiCallsCap > 0
                      ? `${overview.aiGlobalBudget.aiCallsUsed} / ${overview.aiGlobalBudget.aiCallsCap}`
                      : t('admin.aiBudgetUnlimited', { used: overview.aiGlobalBudget.aiCallsUsed })
                  }}
                </span>
              </div>
              <div v-if="overview.aiGlobalBudget.aiCallsCap > 0" class="admin-progress-track">
                <div
                  class="admin-progress-fill"
                  :style="{
                    width: `${Math.min(100, Math.round((overview.aiGlobalBudget.aiCallsUsed / overview.aiGlobalBudget.aiCallsCap) * 100))}%`
                  }"
                />
              </div>
            </div>

            <div class="admin-cat-row">
              <div class="ds-row ds-row--between admin-cat-row__head">
                <strong>{{ t('admin.aiBudgetSearchLabel') }}</strong>
                <span class="ds-text-muted">
                  {{
                    overview.aiGlobalBudget.searchQueriesCap > 0
                      ? `${overview.aiGlobalBudget.searchQueriesUsed} / ${overview.aiGlobalBudget.searchQueriesCap}`
                      : t('admin.aiBudgetDisabled')
                  }}
                </span>
              </div>
              <div v-if="overview.aiGlobalBudget.searchQueriesCap > 0" class="admin-progress-track">
                <div
                  class="admin-progress-fill"
                  :style="{
                    width: `${Math.min(100, Math.round((overview.aiGlobalBudget.searchQueriesUsed / overview.aiGlobalBudget.searchQueriesCap) * 100))}%`
                  }"
                />
              </div>
            </div>
          </div>

          <p class="ds-text-muted admin-user-meta-line">
            {{ t('admin.aiBudgetUserDailyHint', { limit: overview.aiGlobalBudget.dailyUserQuota }) }}
            <template v-if="overview.aiGlobalBudget.searchQueriesCap > 0">
              · {{ t('admin.aiBudgetSearchFreeHint', { cap: overview.aiGlobalBudget.searchQueriesCap }) }}
            </template>
          </p>
        </div>

        <!-- Activité glissante & santé du Catalogue Central -->
        <div class="ds-card ds-stack">
          <div class="ds-row">
            <Activity :size="18" class="admin-section-icon" aria-hidden="true" />
            <h2>{{ t('admin.activityPulseTitle') }}</h2>
          </div>

          <div class="admin-pulse-grid">
            <div class="ds-panel admin-pulse-card">
              <span class="admin-pulse-card__label">{{ t('admin.pulseCatalogNewTitle') }}</span>
              <div class="admin-pulse-windows">
                <div class="admin-pulse-window">
                  <span class="ds-text-muted">{{ t('admin.pulseWindow24h') }}</span>
                  <strong>+{{ overview.rollingActivity.newCatalogBooks24h }}</strong>
                </div>
                <div class="admin-pulse-window">
                  <span class="ds-text-muted">{{ t('admin.pulseWindow7d') }}</span>
                  <strong>+{{ overview.rollingActivity.newCatalogBooks7d }}</strong>
                </div>
                <div class="admin-pulse-window">
                  <span class="ds-text-muted">{{ t('admin.pulseWindow30d') }}</span>
                  <strong>+{{ overview.rollingActivity.newCatalogBooks30d }}</strong>
                </div>
              </div>
            </div>

            <div class="ds-panel admin-pulse-card">
              <span class="admin-pulse-card__label">{{ t('admin.pulseHouseholdNewTitle') }}</span>
              <div class="admin-pulse-windows">
                <div class="admin-pulse-window">
                  <span class="ds-text-muted">{{ t('admin.pulseWindow24h') }}</span>
                  <strong>+{{ overview.rollingActivity.newHouseholdAdditions24h }}</strong>
                </div>
                <div class="admin-pulse-window">
                  <span class="ds-text-muted">{{ t('admin.pulseWindow7d') }}</span>
                  <strong>+{{ overview.rollingActivity.newHouseholdAdditions7d }}</strong>
                </div>
                <div class="admin-pulse-window">
                  <span class="ds-text-muted">{{ t('admin.pulseWindow30d') }}</span>
                  <strong>+{{ overview.rollingActivity.newHouseholdAdditions30d }}</strong>
                </div>
              </div>
            </div>

            <div class="ds-panel admin-pulse-card">
              <span class="admin-pulse-card__label">{{ t('admin.pulseTotalOwnedTitle') }}</span>
              <strong class="admin-pulse-big">{{ overview.catalogHealth.ownedTotalAcrossLibraries }}</strong>
              <span class="ds-text-muted admin-pulse-sub">
                {{
                  t('admin.pulseTotalOwnedSub', {
                    owned: overview.catalogHealth.ownedTotalAcrossLibraries,
                    wish: overview.catalogHealth.wishedTotalAcrossLibraries
                  })
                }}
              </span>
              <span class="ds-text-muted admin-pulse-sub">
                {{
                  t('admin.pulseNewUsersSub', {
                    d7: overview.rollingActivity.newUsers7d,
                    d30: overview.rollingActivity.newUsers30d
                  })
                }}
              </span>
            </div>

            <div class="ds-panel admin-pulse-card">
              <span class="admin-pulse-card__label">{{ t('admin.pulseHealthTitle') }}</span>
              <strong class="admin-pulse-big">{{ overview.catalogHealth.mutualizationPct }} %</strong>
              <span class="ds-text-muted admin-pulse-sub">
                {{
                  t('admin.pulseHealthMutualized', {
                    pct: overview.catalogHealth.mutualizationPct,
                    shared: overview.catalogHealth.sharedBooksCount
                  })
                }}
              </span>
              <span class="ds-text-muted admin-pulse-sub">
                {{
                  t('admin.pulseHealthStructure', {
                    covers: overview.catalogHealth.coverCoveragePct,
                    series: overview.catalogHealth.seriesLinkPct
                  })
                }}
              </span>
            </div>
          </div>
        </div>

        <!-- Évolution du stock Catalogue Central + Répartition catégories -->
        <div class="ds-card ds-stack">
          <div class="ds-row ds-row--between admin-section-head">
            <div class="ds-row">
              <BarChart3 :size="18" class="admin-section-icon" aria-hidden="true" />
              <h2>{{ t('admin.evolutionTitle') }}</h2>
            </div>
            <div class="ds-row admin-period-pills" role="group">
              <button
                v-for="pDays in EVOLUTION_PERIODS"
                :key="pDays"
                type="button"
                class="ds-btn ds-btn--sm"
                :class="{ 'ds-btn--primary': overviewDays === pDays }"
                :disabled="overviewLoading"
                @click="loadOverview(pDays)"
              >
                {{ getEvolutionPeriodLabel(pDays) }}
              </button>
            </div>
          </div>

          <template v-if="evolutionChart">
            <p class="ds-text-muted admin-evolution-summary">
              {{
                t('admin.evolutionSummary', {
                  baseline: evolutionChart.baseline,
                  current: evolutionChart.currentTotal,
                  delta: evolutionChart.deltaCatalog,
                  days: evolutionChart.days,
                  households: evolutionChart.deltaHouseholds
                })
              }}
            </p>

            <div class="admin-chart-wrap">
              <svg
                class="admin-chart-svg"
                :viewBox="`0 0 ${evolutionChart.width} ${evolutionChart.height}`"
                role="img"
                :aria-label="t('admin.evolutionTitle')"
              >
                <line
                  x1="10"
                  :y1="evolutionChart.baseY"
                  :x2="evolutionChart.width - 10"
                  :y2="evolutionChart.baseY"
                  class="admin-chart-axis"
                />
                <rect
                  v-for="pt in evolutionChart.coords"
                  :key="`bar-${pt.date}`"
                  :x="pt.barX"
                  :y="pt.barY"
                  :width="pt.barW"
                  :height="pt.barH"
                  rx="2"
                  class="admin-chart-bar"
                >
                  <title>
                    {{
                      t('admin.evolutionTooltip', {
                        date: formatDayMonth(pt.date),
                        added: pt.newCatalogBooks,
                        total: pt.cumulativeCatalogBooks,
                        households: pt.newHouseholdAdditions
                      })
                    }}
                  </title>
                </rect>
                <path v-if="evolutionChart.areaPath" :d="evolutionChart.areaPath" class="admin-chart-area" />
                <path :d="evolutionChart.linePath" class="admin-chart-line" />
                <circle
                  v-for="pt in evolutionChart.coords"
                  v-show="pt.newCatalogBooks > 0 || evolutionChart.coords.length <= 31"
                  :key="`dot-${pt.date}`"
                  :cx="pt.x"
                  :cy="pt.yCum"
                  :r="pt.newCatalogBooks > 0 ? 3.5 : 2"
                  class="admin-chart-dot"
                >
                  <title>
                    {{
                      t('admin.evolutionTooltip', {
                        date: formatDayMonth(pt.date),
                        added: pt.newCatalogBooks,
                        total: pt.cumulativeCatalogBooks,
                        households: pt.newHouseholdAdditions
                      })
                    }}
                  </title>
                </circle>
              </svg>
              <div class="admin-chart-xlabels ds-text-muted">
                <span>{{ evolutionChart.firstLabel }}</span>
                <span>{{ evolutionChart.midLabel }}</span>
                <span>{{ evolutionChart.lastLabel }}</span>
              </div>
              <div class="admin-chart-legend ds-text-muted">
                <span class="admin-chart-legend__item">
                  <span class="admin-chart-swatch admin-chart-swatch--line" aria-hidden="true" />
                  {{ t('admin.evolutionLegendCumulative') }} ({{ evolutionChart.minCum }} → {{ evolutionChart.maxCum }})
                </span>
                <span class="admin-chart-legend__item">
                  <span class="admin-chart-swatch admin-chart-swatch--bar" aria-hidden="true" />
                  {{ t('admin.evolutionLegendDaily') }}
                </span>
              </div>
            </div>
          </template>
          <p v-else class="ds-text-muted">{{ t('admin.evolutionEmpty') }}</p>

          <div class="admin-categories-block ds-stack--sm">
            <h3>{{ t('admin.categoriesBreakdownTitle') }}</h3>
            <p v-if="overview.categoryBreakdown.length === 0" class="ds-text-muted">
              {{ t('admin.categoriesEmpty') }}
            </p>
            <div v-else class="admin-cat-list">
              <div v-for="cat in overview.categoryBreakdown" :key="cat.category" class="admin-cat-row">
                <div class="ds-row ds-row--between admin-cat-row__head">
                  <strong>{{ cat.category }}</strong>
                  <span class="ds-text-muted">{{ cat.count }} ({{ cat.pct }} %)</span>
                </div>
                <div class="admin-progress-track">
                  <div class="admin-progress-fill" :style="{ width: `${Math.max(2, Math.min(100, cat.pct))}%` }" />
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Fil des derniers imports & ajouts en masse (100 % agrégé, zéro titre) -->
        <div class="ds-card ds-stack">
          <div class="ds-row ds-row--between admin-section-head">
            <h2>{{ t('admin.recentActivityTitle') }}</h2>
            <span class="ds-text-muted admin-privacy-note">{{ t('admin.activityPrivacyHint') }}</span>
          </div>

          <p v-if="overview.recentActivities.length === 0" class="ds-text-muted">
            {{ t('admin.recentActivityEmpty') }}
          </p>
          <div v-else class="ds-stack--sm">
            <div
              v-for="act in overview.recentActivities"
              :key="act.id"
              class="ds-panel admin-activity-row"
            >
              <div class="ds-row ds-row--between admin-activity-row__top">
                <div class="ds-row">
                  <strong>{{ act.username }}</strong>
                  <span v-if="act.libraryName" class="ds-text-muted">· {{ act.libraryName }}</span>
                  <span class="ds-chip">{{ getActivityTypeLabel(act.type) }}</span>
                </div>
                <div class="ds-row">
                  <span class="ds-badge" :class="`admin-status-badge--${act.status}`">
                    {{ getActivityStatusLabel(act.status) }}
                  </span>
                  <span class="ds-text-muted admin-activity-date">{{ formatDateTime(act.createdAt) }}</span>
                </div>
              </div>

              <div
                v-if="act.status === 'running' && act.progressTotal > 0"
                class="admin-progress-track admin-activity-bar"
              >
                <div
                  class="admin-progress-fill"
                  :style="{ width: `${Math.min(100, Math.round((act.progressDone / act.progressTotal) * 100))}%` }"
                />
              </div>

              <div class="ds-chips admin-activity-metrics">
                <span v-if="act.progressTotal > 0" class="ds-badge">
                  {{ t('admin.recentActivityProgress', { done: act.progressDone, total: act.progressTotal }) }}
                </span>
                <span v-if="act.importedCount !== null" class="ds-badge admin-badge--owned">
                  {{ t('admin.recentActivityImportedBadge', { count: act.importedCount }) }}
                </span>
                <span v-if="act.doubtCount !== null && act.doubtCount > 0" class="ds-badge admin-badge--wish">
                  {{ t('admin.recentActivityDoubtBadge', { count: act.doubtCount }) }}
                </span>
                <span v-if="act.unmatchedCount !== null && act.unmatchedCount > 0" class="ds-badge admin-badge--error">
                  {{ t('admin.recentActivityUnmatchedBadge', { count: act.unmatchedCount }) }}
                </span>
                <span v-if="act.durationSec !== null" class="ds-text-muted admin-activity-date">
                  {{ formatDuration(act.durationSec) }}
                </span>
              </div>
            </div>
          </div>
        </div>

        <div class="ds-card ds-stack">
          <h2>{{ t('admin.cronStatusTitle') }}</h2>
          <p v-if="overview.cronRuns.length === 0" class="ds-text-muted">{{ t('admin.cronEmpty') }}</p>
          <div v-else class="ds-stack--sm">
            <div
              v-for="run in overview.cronRuns"
              :key="run.job_name"
              class="ds-panel ds-row ds-row--between"
            >
              <div>
                <strong>{{ run.job_name }}</strong>
                <div class="ds-text-muted">{{ run.last_run_at }} ({{ run.last_run_key }})</div>
              </div>
              <span class="ds-badge ds-badge--accent">{{ run.status }}</span>
            </div>
          </div>
        </div>
      </template>
    </div>

    <!-- ==================== ONGLET 2 : CATALOGUE MAÎTRE (GENRES PAR DÉFAUT + MINIATURES + PAGINATION + BARRE FLOTTANTE) ==================== -->
    <div v-else-if="activeTab === 'catalog'" class="ds-stack">
      <!-- Volet B : Gestion globale des genres par défaut de l'application -->
      <details class="ds-card ds-accordion admin-genres-accordion">
        <summary class="admin-genres-summary">
          <span class="ds-row">
            <Tags :size="17" aria-hidden="true" />
            <strong>{{ t('admin.defaultGenresTitle', { count: globalDefaultGenres.length }) }}</strong>
          </span>
        </summary>

        <div class="ds-stack--sm admin-genres-body">
          <p class="ds-text-muted">{{ t('admin.defaultGenresDesc') }}</p>

          <form class="ds-row" @submit.prevent="handleAddGlobalGenre">
            <input
              v-model="newGlobalGenreInput"
              type="text"
              class="ds-input admin-search-input"
              :placeholder="t('profile.genresAddPlaceholder')"
            />
            <button
              type="submit"
              class="ds-btn ds-btn--primary ds-btn--sm"
              :disabled="globalGenresBusy || !newGlobalGenreInput.trim()"
            >
              <Plus :size="15" aria-hidden="true" />
              {{ t('profile.genresAddBtn') }}
            </button>
            <button
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              :disabled="globalGenresBusy"
              @click="handleResetGlobalGenres"
            >
              <RotateCcw :size="14" aria-hidden="true" />
              {{ t('profile.resetDefaultGenresBtn') }}
            </button>
          </form>

          <div ref="adminGenresListRef" class="ds-chips admin-genres-sortable">
            <span v-for="genre in globalDefaultGenres" :key="genre" class="ds-chip admin-genre-chip">
              <GripVertical :size="14" class="admin-genre-chip__grip" aria-hidden="true" />
              <span>{{ genre }}</span>
              <button
                type="button"
                class="ds-chip__remove"
                :aria-label="t('app.delete')"
                :disabled="globalGenresBusy"
                @click.stop="handleRemoveGlobalGenre(genre)"
              >
                ×
              </button>
            </span>
          </div>
        </div>
      </details>

      <form class="ds-card ds-row admin-filter-bar" @submit.prevent="catalogPage = 1; loadCatalog()">
        <input
          v-model="catalogSearch"
          type="search"
          class="ds-input admin-search-input"
          :placeholder="t('admin.catalogSearchPlaceholder')"
        />
        <select v-model="catalogFilter" class="ds-input admin-select" @change="catalogPage = 1; loadCatalog()">
          <option value="all">{{ t('admin.filterAll') }}</option>
          <option value="no_cover">{{ t('admin.filterNoCover') }}</option>
          <option value="no_series">{{ t('admin.filterNoSeries') }}</option>
        </select>
        <select v-model="catalogCategory" class="ds-input admin-select" @change="catalogPage = 1; loadCatalog()">
          <option value="">{{ t('social.allCategories') }}</option>
          <option v-for="cat in BOOK_MAIN_CATEGORIES" :key="cat" :value="cat">{{ cat }}</option>
        </select>
        <select
          v-model="catalogSort"
          class="ds-input admin-select"
          :aria-label="t('admin.catalogSortAriaLabel')"
          @change="catalogPage = 1; loadCatalog()"
        >
          <option v-for="sortKey in ADMIN_CATALOG_SORT_KEYS" :key="sortKey" :value="sortKey">
            {{ getCatalogSortLabel(sortKey) }}
          </option>
        </select>
        <button type="submit" class="ds-btn ds-btn--primary">
          <Search :size="15" aria-hidden="true" />
          {{ t('app.search') }}
        </button>
      </form>

      <div class="ds-row ds-row--between">
        <button type="button" class="ds-btn ds-btn--sm" @click="toggleSelectAllCatalog">
          {{ t('collection.selectAll') }}
        </button>
        <span class="ds-text-muted">{{ t('collection.booksCount', { count: catalogTotal }) }}</span>
      </div>

      <p v-if="catalogLoading" class="ds-card ds-text-muted">{{ t('app.loading') }}</p>
      <p v-else-if="catalogItems.length === 0" class="ds-card ds-text-muted">{{ t('admin.catalogEmpty') }}</p>

      <div v-else class="ds-stack--sm">
        <div
          v-for="item in catalogItems"
          :key="item.id"
          class="ds-card ds-row ds-row--between admin-book-row"
        >
          <div class="ds-row admin-book-main">
            <label class="admin-book-check" @click.stop>
              <input
                type="checkbox"
                :checked="selectedBookIds.includes(item.id)"
                :aria-label="t('collection.selectItem', { title: item.title })"
                @change="toggleSelectBook(item.id)"
              />
            </label>

            <span class="admin-book-cover">
              <img
                v-if="item.coverUrl"
                :src="item.coverUrl"
                :alt="item.title"
                loading="lazy"
              />
              <span v-else class="admin-book-cover__placeholder">
                {{ item.title.slice(0, 2).toUpperCase() }}
              </span>
            </span>

            <div class="ds-stack admin-book-info">
              <strong>{{ item.title }}</strong>
              <span class="ds-text-muted">
                {{ item.authors.join(', ') || t('app.unknownAuthor') }}
                <template v-if="item.seriesName"> · {{ item.seriesName }}</template>
                <template v-if="item.volumeNumber !== null"> #{{ item.volumeNumber }}</template>
                <template v-if="item.publishYear"> · {{ item.publishYear }}</template>
                <template v-if="item.primaryIsbn13"> · {{ item.primaryIsbn13 }}</template>
                <template v-if="item.createdAt">
                  · {{ t('admin.catalogAddedDateLabel', { date: formatShortDate(item.createdAt) }) }}
                </template>
              </span>
              <div class="ds-chips">
                <span class="ds-chip">{{ item.mainCategory }}</span>
                <span v-for="sub in item.subgenres" :key="sub" class="ds-chip">{{ sub }}</span>
                <span v-if="item.lockedFields.length > 0" class="ds-badge ds-badge--accent">
                  {{ t('admin.lockedBadge', { count: item.lockedFields.length }) }}
                </span>
                <span v-if="item.householdsCount > 0" class="ds-badge">
                  {{ t('admin.householdsCountBadge', { count: item.householdsCount }) }}
                </span>
              </div>
            </div>
          </div>

          <div class="ds-row admin-book-actions">
            <button type="button" class="ds-btn ds-btn--sm" @click="openBulkModal([item.id], item)">
              <Edit3 :size="14" aria-hidden="true" />
              {{ t('app.edit') }}
            </button>
            <button
              type="button"
              class="ds-btn ds-btn--danger-soft ds-btn--sm"
              :aria-label="t('app.delete')"
              @click="openDeleteModal([item.id])"
            >
              <Trash2 :size="14" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      <PaginationBar
        :page="catalogPage"
        :total-pages="catalogTotalPages"
        :page-size="catalogPageSize"
        :total-items="catalogTotal"
        @update:page="catalogPage = $event; loadCatalog()"
        @update:page-size="catalogPageSize = $event; catalogPage = 1; loadCatalog()"
      />

      <BatchActionBar :custom-count="selectedBookIds.length" @clear="selectedBookIds = []">
        <template #actions>
          <button
            type="button"
            class="ds-btn ds-btn--primary ds-btn--sm"
            @click="openBulkModal(selectedBookIds)"
          >
            <Edit3 :size="14" aria-hidden="true" />
            {{ t('admin.bulkEditBtn', { count: selectedBookIds.length }) }}
          </button>
          <button
            type="button"
            class="ds-btn ds-btn--danger-soft ds-btn--sm"
            @click="openDeleteModal(selectedBookIds)"
          >
            <Trash2 :size="14" aria-hidden="true" />
            {{ t('admin.bulkDeleteBtn', { count: selectedBookIds.length }) }}
          </button>
        </template>
      </BatchActionBar>
    </div>

    <!-- ==================== ONGLET 3 : COMPTES & MAINTENANCE ==================== -->
    <div v-else-if="activeTab === 'users'" class="ds-stack">
      <div class="ds-card ds-stack">
        <h2>{{ t('admin.maintenanceTitle') }}</h2>
        <div class="admin-maintenance-list">
          <div class="admin-maintenance-item">
            <button
              type="button"
              class="ds-btn ds-btn--primary"
              :disabled="maintenanceBusy"
              @click="runMaintenance('release_sweep')"
            >
              {{ t('admin.runNightlySweepBtn') }}
            </button>
            <HelpTooltip :title="t('admin.runNightlySweepBtn')" :text="t('admin.runNightlySweepHelp')" />
          </div>

          <div class="admin-maintenance-item">
            <button
              type="button"
              class="ds-btn"
              :disabled="maintenanceBusy"
              @click="runMaintenance('manual_book_matches')"
            >
              {{ t('admin.runManualMatchesBtn') }}
            </button>
            <HelpTooltip :title="t('admin.runManualMatchesBtn')" :text="t('admin.runManualMatchesHelp')" />
          </div>

          <div class="admin-maintenance-item">
            <button
              type="button"
              class="ds-btn"
              :disabled="maintenanceBusy"
              @click="runMaintenance('purge_orphan_covers')"
            >
              {{ t('admin.purgeCoversBtn') }}
            </button>
            <HelpTooltip :title="t('admin.purgeCoversBtn')" :text="t('admin.purgeCoversHelp')" />
          </div>

          <div class="admin-maintenance-item">
            <button
              type="button"
              class="ds-btn"
              :disabled="maintenanceBusy"
              @click="runMaintenance('purge_logs')"
            >
              {{ t('admin.purgeLogsBtn') }}
            </button>
            <HelpTooltip :title="t('admin.purgeLogsBtn')" :text="t('admin.purgeLogsHelp')" />
          </div>

          <div class="admin-maintenance-item">
            <button
              type="button"
              class="ds-btn"
              :disabled="maintenanceBusy"
              @click="runMaintenance('backfill_creator_roles')"
            >
              {{ t('admin.backfillRolesBtn') }}
            </button>
            <HelpTooltip :title="t('admin.backfillRolesBtn')" :text="t('admin.backfillRolesHelp')" />
          </div>
        </div>
      </div>

      <div class="ds-card ds-stack">
        <h2>{{ t('admin.usersTableTitle', { count: users.length }) }}</h2>
        <p v-if="usersLoading" class="ds-text-muted">{{ t('app.loading') }}</p>
        <div v-else class="ds-stack--sm">
          <div v-for="u in users" :key="u.id" class="ds-panel ds-row ds-row--between admin-book-row">
            <div class="ds-stack--sm admin-user-info">
              <div class="ds-row">
                <strong>{{ u.username }}</strong>
                <span v-if="u.isAdmin" class="ds-badge ds-badge--accent">{{ t('profile.adminBadge') }}</span>
                <span v-if="u.isBanned" class="ds-badge ds-badge--danger">{{ t('admin.userBannedBadge') }}</span>
              </div>
              <div class="ds-text-muted">
                {{ u.email }}
                <template v-if="u.libraryName"> · {{ u.libraryName }}</template>
                · {{ t('admin.usersJoinedLabel', { date: formatShortDate(u.createdAt) }) }}
              </div>
              <div class="ds-chips">
                <span class="ds-badge admin-badge--owned">
                  {{ t('admin.usersCollectionSummary', { owned: u.ownedCount, wish: u.wishedCount }) }}
                </span>
                <span v-if="u.importsCount > 0" class="ds-badge">
                  {{ t('admin.usersImportsSummary', { count: u.importsCount }) }}
                </span>
                <span v-else class="ds-chip">
                  {{ t('admin.usersImportsNone') }}
                </span>
                <span
                  v-if="u.lastImportStatus === 'running' || u.lastImportStatus === 'pending'"
                  class="ds-badge admin-status-badge--running"
                >
                  {{
                    t('admin.usersLastImportRunning', {
                      done: u.lastImportProgressDone ?? 0,
                      total: u.lastImportProgressTotal ?? 0
                    })
                  }}
                </span>
                <span
                  v-else-if="u.lastImportStatus === 'done' && u.lastImportImportedCount !== null"
                  class="ds-badge"
                >
                  {{ t('admin.usersLastImportDone', { count: u.lastImportImportedCount }) }}
                </span>
                <span v-else-if="u.lastImportStatus === 'error'" class="ds-badge admin-badge--error">
                  {{ t('admin.usersLastImportError') }}
                </span>
              </div>
              <div class="ds-text-muted admin-user-meta-line">
                {{
                  u.lastActivityAt
                    ? t('admin.usersLastActivityLabel', { date: formatDateTime(u.lastActivityAt) })
                    : t('admin.usersNoActivityYet')
                }}
                · {{ t('admin.usersAiUsage', { day: u.aiDayUsed ?? 0, month: u.aiMonthUsed, total: u.aiTotalUsed }) }}
              </div>
            </div>

            <div class="ds-row">
              <button type="button" class="ds-btn ds-btn--sm" @click="handleResetAiQuota(u.id)">
                <RotateCcw :size="14" aria-hidden="true" />
                {{ t('admin.resetAiQuotaBtn') }}
              </button>

              <template v-if="u.id !== authStore.profile?.user.id">
                <button
                  v-if="u.isBanned"
                  type="button"
                  class="ds-btn ds-btn--soft ds-btn--sm"
                  :disabled="banBusy"
                  @click="handleUnbanUser(u)"
                >
                  <UserCheck :size="14" aria-hidden="true" />
                  {{ t('admin.unbanUserBtn') }}
                </button>
                <button
                  v-else
                  type="button"
                  class="ds-btn ds-btn--danger-soft ds-btn--sm"
                  :disabled="banBusy"
                  @click="banConfirmUser = u"
                >
                  <Ban :size="14" aria-hidden="true" />
                  {{ t('admin.banUserBtn') }}
                </button>
              </template>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- ==================== ONGLET 4 : LOGS PIPELINE ==================== -->
    <div v-else class="ds-stack">
      <form class="ds-card ds-row admin-filter-bar" @submit.prevent="loadLogs">
        <input
          v-model="logChannel"
          type="text"
          class="ds-input admin-select"
          :placeholder="t('admin.logsFilterChannel')"
        />
        <input
          v-model="logStage"
          type="text"
          class="ds-input admin-select"
          :placeholder="t('admin.logsFilterStage')"
        />
        <input
          v-model="logStatus"
          type="text"
          class="ds-input admin-select"
          :placeholder="t('admin.logsFilterStatus')"
        />
        <input
          v-model="logQuery"
          type="search"
          class="ds-input admin-search-input"
          :placeholder="t('admin.logsSearchPlaceholder')"
        />
        <button type="submit" class="ds-btn ds-btn--primary">
          <Search :size="15" aria-hidden="true" />
          {{ t('app.search') }}
        </button>
        <button type="button" class="ds-btn" @click="exportLogsJson">
          <Download :size="15" aria-hidden="true" />
          {{ t('admin.exportLogsBtn') }}
        </button>
        <button type="button" class="ds-btn ds-btn--danger-soft" @click="handlePurgeLogs">
          <Trash2 :size="15" aria-hidden="true" />
          {{ t('admin.purgeLogsBtn') }}
        </button>
      </form>

      <p v-if="logsLoading" class="ds-card ds-text-muted">{{ t('app.loading') }}</p>
      <p v-else-if="logs.length === 0" class="ds-card ds-text-muted">{{ t('admin.logsEmpty') }}</p>

      <div v-else class="ds-stack--sm">
        <details v-for="log in logs" :key="log.id" class="ds-card">
          <summary class="ds-row ds-row--between admin-log-summary">
            <span>
              <span class="ds-badge">{{ log.channel }}</span>
              <span class="ds-badge">{{ log.stage }}</span>
              <span class="ds-badge ds-badge--accent">{{ log.status }}</span>
              {{ log.summary }}
            </span>
            <span class="ds-text-muted">
              <template v-if="log.duration_ms !== null">{{ log.duration_ms }} ms · </template>
              {{ log.created_at }}
            </span>
          </summary>
          <pre v-if="log.payload_json" class="admin-log-pre">{{ log.payload_json }}</pre>
        </details>
      </div>
    </div>

    <!-- Modale Édition Catalogue Maître (Couche 2 locked_fields) -->
    <BaseModal
      :open="bulkModalOpen"
      :title="t('admin.bulkModalTitle', { count: bulkTargetIds.length })"
      @close="bulkModalOpen = false"
    >
      <div class="ds-stack">
        <p class="ds-text-muted">{{ t('admin.bulkModalHint') }}</p>

        <div class="ds-field">
          <label class="ds-row">
            <input v-model="bulkForm.enableTitle" type="checkbox" />
            <span>{{ t('scan.fieldTitle') }}</span>
          </label>
          <input v-if="bulkForm.enableTitle" v-model="bulkForm.title" type="text" class="ds-input" />
        </div>

        <div class="ds-field">
          <label class="ds-row">
            <input v-model="bulkForm.enableAuthors" type="checkbox" />
            <span>{{ t('book.authorsLabel') }}</span>
          </label>
          <CreatorsFields
            v-if="bulkForm.enableAuthors"
            v-model:authors-text="bulkForm.authors"
            v-model:scriptwriters-text="bulkForm.scriptwriters"
            v-model:illustrators-text="bulkForm.illustrators"
            v-model:colorists-text="bulkForm.colorists"
            hide-authors-label
            id-prefix="admin-bulk"
          />
        </div>

        <div class="ds-field">
          <label class="ds-row">
            <input v-model="bulkForm.enableSeriesName" type="checkbox" />
            <span>{{ t('scan.fieldSeries') }}</span>
          </label>
          <input v-if="bulkForm.enableSeriesName" v-model="bulkForm.seriesName" type="text" class="ds-input" />
        </div>

        <div class="ds-field">
          <label class="ds-row">
            <input v-model="bulkForm.enableVolumeNumber" type="checkbox" />
            <span>{{ t('scan.fieldVolume') }}</span>
          </label>
          <input v-if="bulkForm.enableVolumeNumber" v-model="bulkForm.volumeNumber" type="number" step="0.5" class="ds-input" />
        </div>

        <div class="ds-field">
          <label class="ds-row">
            <input v-model="bulkForm.enablePublisher" type="checkbox" />
            <span>{{ t('book.publisherLabel') }}</span>
          </label>
          <input v-if="bulkForm.enablePublisher" v-model="bulkForm.publisher" type="text" class="ds-input" />
        </div>

        <div class="ds-field">
          <label class="ds-row">
            <input v-model="bulkForm.enablePublishYear" type="checkbox" />
            <span>{{ t('book.publishYearLabel') }}</span>
          </label>
          <input v-if="bulkForm.enablePublishYear" v-model="bulkForm.publishYear" type="text" class="ds-input" />
        </div>

        <div class="ds-field">
          <label class="ds-row">
            <input v-model="bulkForm.enableMainCategory" type="checkbox" />
            <span>{{ t('book.categoryLabel') }}</span>
          </label>
          <select v-if="bulkForm.enableMainCategory" v-model="bulkForm.mainCategory" class="ds-input">
            <option v-for="cat in BOOK_MAIN_CATEGORIES" :key="cat" :value="cat">{{ cat }}</option>
          </select>
        </div>

        <!-- Volet A : Édition Couche 2 des sous-genres (brique DRY GenresPicker) -->
        <div class="ds-field">
          <label class="ds-row">
            <input v-model="bulkForm.enableSubgenres" type="checkbox" />
            <span>{{ t('admin.bulkSubgenresLabel') }}</span>
          </label>
          <div v-if="bulkForm.enableSubgenres" class="admin-bulk-genres-box">
            <GenresPicker
              v-model="bulkForm.subgenres"
              :available-genres="globalDefaultGenres"
              hide-label
              embedded
              :placeholder="t('admin.bulkSubgenresCustomPlaceholder')"
            />
          </div>
        </div>
      </div>

      <template #footer>
        <button type="button" class="ds-btn" :disabled="bulkSaving" @click="bulkModalOpen = false">
          {{ t('app.cancel') }}
        </button>
        <button type="button" class="ds-btn ds-btn--primary" :disabled="bulkSaving" @click="submitBulkEdit">
          {{ bulkSaving ? t('app.loading') : t('app.save') }}
        </button>
      </template>
    </BaseModal>

    <!-- Modale Confirmation Suppression Catalogue Maître -->
    <BaseModal
      :open="deleteModalOpen"
      :title="t('admin.bulkDeleteConfirmTitle', { count: deleteTargetIds.length })"
      max-width="460px"
      @close="deleteModalOpen = false"
    >
      <div class="ds-stack--sm">
        <p>{{ t('admin.bulkDeleteConfirmDesc') }}</p>
        <p v-if="deleteTargetHouseholdsCount > 0" class="ds-banner ds-banner--warning" role="alert">
          {{ t('admin.bulkDeleteHouseholdsWarning', { count: deleteTargetHouseholdsCount }) }}
        </p>
      </div>
      <template #footer>
        <button type="button" class="ds-btn" :disabled="deletingBooks" @click="deleteModalOpen = false">
          {{ t('app.cancel') }}
        </button>
        <button type="button" class="ds-btn ds-btn--danger" :disabled="deletingBooks" @click="confirmDeleteBooks">
          {{ deletingBooks ? t('app.loading') : t('app.delete') }}
        </button>
      </template>
    </BaseModal>

    <!-- Modale Confirmation Bannissement (Soft delete) -->
    <BaseModal
      :open="banConfirmUser !== null"
      :title="t('admin.banUserConfirmTitle', { name: banConfirmUser?.username ?? '' })"
      max-width="440px"
      @close="banConfirmUser = null"
    >
      <p>{{ t('admin.banUserConfirmDesc') }}</p>
      <template #footer>
        <button type="button" class="ds-btn" :disabled="banBusy" @click="banConfirmUser = null">
          {{ t('app.cancel') }}
        </button>
        <button type="button" class="ds-btn ds-btn--danger" :disabled="banBusy" @click="confirmBanUser">
          {{ banBusy ? t('app.loading') : t('admin.banUserBtn') }}
        </button>
      </template>
    </BaseModal>
  </section>
</template>

<style scoped>
.admin-tabs-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-2);
}

@media (min-width: 640px) {
  .admin-tabs-grid {
    display: flex;
    flex-wrap: wrap;
  }
}

.admin-tab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  text-align: center;
  min-block-size: 40px;
  padding: 0.45rem 0.75rem;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-strong);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 0.85rem;
  font-weight: 600;
  line-height: 1.25;
  cursor: pointer;
  box-shadow: var(--shadow-sm);
  transition: background-color 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}

.admin-tab-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: 20px;
  padding: 1px 6px;
  border-radius: var(--radius-pill);
  font-size: 0.72rem;
  font-weight: 700;
  background: var(--warning-bg);
  color: var(--warning-text);
}

.admin-tab-badge--unread {
  background: var(--danger);
  color: var(--danger-contrast);
}

.admin-tab-btn--active .admin-tab-badge {
  background: var(--bg-surface);
  color: var(--accent);
}

.admin-tab-btn:hover {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
}

.admin-tab-btn--active {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--text-on-accent);
}

.admin-tab-btn--active:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: var(--text-on-accent);
}

.admin-kpi-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
}

@media (min-width: 640px) {
  .admin-kpi-grid {
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  }
}

.admin-kpi {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  text-align: left;
}

.admin-kpi--clickable {
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, transform 0.12s ease;
}

.admin-kpi--clickable:hover {
  border-color: var(--accent-border);
  background: var(--accent-soft);
}

.admin-kpi__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-1);
  width: 100%;
}

.admin-kpi__arrow {
  color: var(--text-muted);
  flex-shrink: 0;
}

.admin-kpi strong {
  font-size: 1.6rem;
  color: var(--accent);
}

.admin-filter-bar {
  flex-wrap: wrap;
}

.admin-search-input {
  flex: 1;
  min-width: 180px;
}

.admin-select {
  width: auto;
  min-width: 130px;
}

.admin-book-row {
  flex-wrap: wrap;
  gap: var(--space-3);
}

.admin-book-main {
  align-items: center;
  flex: 1;
  min-width: 220px;
  gap: var(--space-3);
}

.admin-book-check {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-inline-size: 38px;
  min-block-size: 38px;
  cursor: pointer;
  flex-shrink: 0;
}

.admin-book-check input {
  width: 18px;
  height: 18px;
  accent-color: var(--accent);
}

.admin-book-cover {
  width: 46px;
  min-width: 46px;
  aspect-ratio: 2 / 3;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.admin-book-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.admin-book-cover__placeholder {
  font-size: 0.72rem;
  font-weight: 700;
  color: var(--text-muted);
}

.admin-book-info {
  gap: var(--space-1);
  min-width: 0;
}

.admin-maintenance-list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}

.admin-maintenance-item {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

.admin-log-summary {
  cursor: pointer;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.admin-version-badge--outdated {
  background: var(--warning-bg);
  color: var(--warning-text);
  border-color: var(--warning-text);
}

.admin-log-pre {
  margin-top: var(--space-3);
  padding: var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  overflow-x: auto;
  font-size: 0.8rem;
}

.admin-genres-accordion {
  padding: var(--space-3) var(--space-4);
}

.admin-genres-summary {
  cursor: pointer;
}

.admin-genres-body {
  margin-top: var(--space-3);
}

.admin-genres-sortable {
  gap: var(--space-2);
}

.admin-genre-chip {
  cursor: grab;
  user-select: none;
  touch-action: manipulation;
}

.admin-genre-chip__grip {
  color: var(--text-muted);
  flex-shrink: 0;
}

.admin-bulk-genres-box {
  margin-top: var(--space-2);
}

.admin-stats-toolbar {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.admin-privacy-note {
  font-size: 0.8rem;
}

.admin-kpi__sub {
  font-size: 0.76rem;
  color: var(--text-muted);
}

.admin-section-icon {
  color: var(--accent);
  flex-shrink: 0;
}

.admin-section-head {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.admin-pulse-grid {
  display: grid;
  grid-template-columns: repeat(1, minmax(0, 1fr));
  gap: var(--space-3);
}

@media (min-width: 640px) {
  .admin-pulse-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.admin-pulse-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.admin-pulse-card__label {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.admin-pulse-windows {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--space-2);
}

.admin-pulse-window {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
}

.admin-pulse-window span {
  font-size: 0.74rem;
}

.admin-pulse-window strong {
  font-size: 1.05rem;
  color: var(--accent);
}

.admin-pulse-big {
  font-size: 1.35rem;
  color: var(--accent);
}

.admin-pulse-sub {
  font-size: 0.8rem;
}

.admin-period-pills {
  flex-wrap: wrap;
  gap: var(--space-1);
}

.admin-evolution-summary {
  font-size: 0.84rem;
}

.admin-chart-wrap {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  border: 1px solid var(--border-subtle);
}

.admin-chart-svg {
  width: 100%;
  height: auto;
  display: block;
}

.admin-chart-axis {
  stroke: var(--border-strong);
  stroke-width: 1;
}

.admin-chart-bar {
  fill: var(--accent-border);
  opacity: 0.85;
}

.admin-chart-area {
  fill: var(--accent-soft);
  opacity: 0.55;
}

.admin-chart-line {
  fill: none;
  stroke: var(--accent);
  stroke-width: 2.25;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.admin-chart-dot {
  fill: var(--accent);
  stroke: var(--bg-surface);
  stroke-width: 1.5;
}

.admin-chart-xlabels {
  display: flex;
  justify-content: space-between;
  font-size: 0.76rem;
}

.admin-chart-legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  font-size: 0.76rem;
}

.admin-chart-legend__item {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.admin-chart-swatch {
  display: inline-block;
  width: 12px;
  height: 8px;
  border-radius: 2px;
}

.admin-chart-swatch--line {
  background: var(--accent);
}

.admin-chart-swatch--bar {
  background: var(--accent-border);
}

.admin-categories-block {
  padding-top: var(--space-2);
  border-top: 1px solid var(--border-subtle);
}

.admin-cat-list {
  display: grid;
  grid-template-columns: repeat(1, minmax(0, 1fr));
  gap: var(--space-2);
}

@media (min-width: 640px) {
  .admin-cat-list {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-3);
  }
}

.admin-cat-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.admin-cat-row__head {
  font-size: 0.84rem;
}

.admin-progress-track {
  width: 100%;
  height: 7px;
  border-radius: var(--radius-pill);
  background: var(--bg-elevated);
  overflow: hidden;
}

.admin-progress-fill {
  height: 100%;
  border-radius: var(--radius-pill);
  background: var(--accent);
  transition: width 0.2s ease;
}

.admin-activity-row {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.admin-activity-row__top {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.admin-activity-bar {
  height: 6px;
}

.admin-activity-metrics {
  align-items: center;
  gap: var(--space-2);
}

.admin-activity-date {
  font-size: 0.78rem;
}

.admin-status-badge--running {
  background: var(--accent-soft);
  color: var(--accent);
  border-color: var(--accent-border);
}

.admin-status-badge--pending {
  background: var(--warning-bg);
  color: var(--warning-text);
}

.admin-status-badge--done {
  background: var(--success-bg);
  color: var(--success-text);
}

.admin-status-badge--error,
.admin-badge--error {
  background: var(--danger-soft);
  color: var(--danger);
  border-color: var(--danger-border);
}

.admin-badge--owned {
  background: var(--status-owned-bg);
  color: var(--status-owned-text);
}

.admin-badge--wish {
  background: var(--status-wish-bg);
  color: var(--status-wish-text);
}

.admin-user-info {
  flex: 1;
  min-width: 220px;
}

.admin-user-meta-line {
  font-size: 0.8rem;
}
</style>
