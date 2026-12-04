<!-- src/client/components/import/ImportReportPanel.vue -->
<!-- Rapport d'import détaillé 3 catégories (Succès certains / Doutes à vérifier / Échecs) avec pagination,
     export CSV et actions directes 100 % DRY réutilisant BookLookupModal & PaginationBar. -->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Square,
  XCircle
} from '@lucide/vue';
import BookLookupModal, { type BookLookupHints } from '../modals/BookLookupModal.vue';
import BookCreateModal from '../modals/BookCreateModal.vue';
import type { BookCreateFormInitial } from '../books/BookCreateForm.vue';
import ImportCompareModal from './ImportCompareModal.vue';
import PaginationBar from '../base/PaginationBar.vue';
import { apiDownloadFile, apiRequest, ApiClientError } from '../../api/client';
import { useAuthStore } from '../../stores/auth.store';
import { useJobsStore } from '../../stores/jobs.store';
import { useLibraryStore } from '../../stores/library.store';
import { useUiStore } from '../../stores/ui.store';
import type { PhotoCandidateOption } from '../../stores/scan.store';
import type {
  BackgroundJobStatus,
  BackgroundJobView,
  BookView,
  ImportAiRescueJobResultPayload,
  ImportDoubtReason,
  ImportHistoryEntry,
  ImportReportBucket,
  ImportReportItemView,
  ImportReportPayload,
  LibraryBookOverrides
} from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const props = defineProps<{
  latestJobId?: string | null;
  latestJobStatus?: BackgroundJobStatus | null;
}>();

const authStore = useAuthStore();
const jobsStore = useJobsStore();
const libraryStore = useLibraryStore();
const uiStore = useUiStore();

const history = ref<ImportHistoryEntry[]>([]);
const selectedJobId = ref<string>('');
const activeBucket = ref<ImportReportBucket>('doubt');
const searchQuery = ref('');
const page = ref(1);
const pageSize = ref(20);
const loading = ref(false);
const report = ref<ImportReportPayload | null>(null);
const busyRowNumber = ref<number | null>(null);

// Modale DRY BookLookupModal pour "Ce n'est pas le bon livre" (sur Doute) ou "Rechercher & ajouter" (sur Échec)
const lookupOpen = ref(false);
const lookupActionMode = ref<'replace' | 'add'>('replace');
const lookupTargetItem = ref<ImportReportItemView | null>(null);
const lookupSubmitting = ref(false);

// Modale DRY BookCreateModal pour la création manuelle complète depuis le rapport d'import
const manualCreateOpen = ref(false);
const manualCreateInitial = ref<BookCreateFormInitial | undefined>(undefined);
const manualCreateTargetItem = ref<ImportReportItemView | null>(null);
const manualCreateActionMode = ref<'replace' | 'add'>('add');

// Modale de comparaison champ par champ (Votre fichier vs Catalogue en ligne)
const compareOpen = ref(false);
const compareTargetItem = ref<ImportReportItemView | null>(null);
const compareSubmitting = ref(false);

const totalPages = computed(() =>
  report.value ? Math.max(1, Math.ceil(report.value.totalFiltered / report.value.pageSize)) : 1
);

const lookupFileHints = computed<BookLookupHints | undefined>(() => {
  const item = lookupTargetItem.value;
  if (!item) return undefined;
  return {
    title: item.input.title ?? undefined,
    series: item.input.series ?? undefined,
    volumeNumber: item.input.volumeNumber ?? undefined,
    author: item.input.author ?? undefined,
    publisher: item.input.publisher ?? undefined,
    isbn: item.input.isbn ?? undefined
  };
});

function parseLookupAuthors(raw: string | null | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(/[;/|&]|,\s+(?=[A-ZÀ-Ÿ])/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 2);
}

function doubtReasonLabel(code: ImportDoubtReason): string {
  switch (code) {
    case 'ai_rescued':
      return t('profile.importReportReason_ai_rescued');
    case 'volume_mismatch':
      return t('profile.importReportReason_volume_mismatch');
    case 'series_mismatch':
      return t('profile.importReportReason_series_mismatch');
    case 'title_mismatch':
      return t('profile.importReportReason_title_mismatch');
    case 'author_mismatch':
      return t('profile.importReportReason_author_mismatch');
    case 'integral_mismatch':
      return t('profile.importReportReason_integral_mismatch');
  }
}

function formatInputLine(item: ImportReportItemView): string {
  const parts: string[] = [];
  if (item.input.series) {
    parts.push(item.input.volumeNumber ? `${item.input.series} T.${item.input.volumeNumber}` : item.input.series);
  }
  if (item.input.title) parts.push(item.input.title);
  if (item.input.author) parts.push(item.input.author);
  if (item.input.isbn) parts.push(`ISBN ${item.input.isbn}`);
  return parts.length > 0 ? parts.join(' · ') : '—';
}

function formatMatchedLine(item: ImportReportItemView): string {
  if (!item.matched) return '—';
  const parts: string[] = [];
  if (item.matched.seriesName) {
    parts.push(
      item.matched.volumeNumber !== null
        ? `${item.matched.seriesName} T.${item.matched.volumeNumber}`
        : item.matched.seriesName
    );
  }
  if (item.matched.title) parts.push(item.matched.title);
  if (item.matched.authors.length > 0) parts.push(item.matched.authors.slice(0, 3).join(', '));
  return parts.length > 0 ? parts.join(' · ') : '—';
}

function pickDefaultBucket(summary: ImportReportPayload['summary']): ImportReportBucket {
  if (summary.doubtCount > 0) return 'doubt';
  if (summary.failedCount > 0) return 'failed';
  return 'certain';
}

async function fetchReport(autoPickTab = false): Promise<void> {
  if (!selectedJobId.value) return;
  loading.value = true;
  try {
    const params = new URLSearchParams({
      bucket: activeBucket.value,
      page: String(page.value),
      pageSize: String(pageSize.value)
    });
    if (searchQuery.value.trim()) {
      params.set('q', searchQuery.value.trim());
    }
    const res = await apiRequest<{ ok: true; report: ImportReportPayload }>(
      `/api/me/imports/${encodeURIComponent(selectedJobId.value)}/report?${params.toString()}`
    );
    report.value = res.report;

    if (autoPickTab) {
      const preferred = pickDefaultBucket(res.report.summary);
      if (preferred !== activeBucket.value) {
        activeBucket.value = preferred;
        page.value = 1;
        const params2 = new URLSearchParams({
          bucket: preferred,
          page: '1',
          pageSize: String(pageSize.value)
        });
        const res2 = await apiRequest<{ ok: true; report: ImportReportPayload }>(
          `/api/me/imports/${encodeURIComponent(selectedJobId.value)}/report?${params2.toString()}`
        );
        report.value = res2.report;
      }
    }
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    loading.value = false;
  }
}

async function loadHistory(preferJobId?: string | null): Promise<void> {
  try {
    const res = await apiRequest<{ ok: true; imports: ImportHistoryEntry[] }>('/api/me/imports?limit=10');
    const finished = res.imports.filter((j) => j.status === 'done');
    history.value = finished;
    if (finished.length === 0) {
      selectedJobId.value = '';
      report.value = null;
      return;
    }
    const targetId =
      (preferJobId && finished.some((f) => f.jobId === preferJobId) ? preferJobId : null) ??
      (selectedJobId.value && finished.some((f) => f.jobId === selectedJobId.value) ? selectedJobId.value : null) ??
      finished[0].jobId;

    const changedJob = targetId !== selectedJobId.value;
    selectedJobId.value = targetId;
    if (changedJob || !report.value) {
      page.value = 1;
      searchQuery.value = '';
      await fetchReport(true);
    }
  } catch {
    // silencieux si hors-ligne
  }
}

function selectBucket(bucket: ImportReportBucket): void {
  if (activeBucket.value === bucket) return;
  activeBucket.value = bucket;
  page.value = 1;
  void fetchReport(false);
}

function handleJobChange(): void {
  page.value = 1;
  searchQuery.value = '';
  void fetchReport(true);
}

function handleSearchSubmit(): void {
  page.value = 1;
  void fetchReport(false);
}

function handlePageChange(next: number): void {
  page.value = next;
  void fetchReport(false);
}

function handlePageSizeChange(next: number): void {
  pageSize.value = next;
  page.value = 1;
  void fetchReport(false);
}

async function downloadCsv(scope: 'issues' | 'all'): Promise<void> {
  if (!selectedJobId.value) return;
  try {
    await apiDownloadFile(
      `/api/me/imports/${encodeURIComponent(selectedJobId.value)}/report.csv?scope=${scope}`,
      `rapport-import-${scope}.csv`
    );
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  }
}

async function handleVerifyRow(item: ImportReportItemView): Promise<void> {
  if (!selectedJobId.value) return;
  busyRowNumber.value = item.rowNumber;
  try {
    await apiRequest(`/api/me/imports/${encodeURIComponent(selectedJobId.value)}/report/action`, {
      method: 'POST',
      body: { rowNumber: item.rowNumber, action: 'verify' }
    });
    uiStore.pushToast(t('profile.importReportVerifiedToast', { row: item.rowNumber }), 'success', 2400);
    await fetchReport(false);
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    busyRowNumber.value = null;
  }
}

function openCompareForItem(item: ImportReportItemView): void {
  compareTargetItem.value = item;
  compareOpen.value = true;
}

async function handleSaveCompareChoices(payload: {
  overrides: LibraryBookOverrides;
  hasOverrides: boolean;
}): Promise<void> {
  const item = compareTargetItem.value;
  if (!item || !item.resolvedBookId || !selectedJobId.value) return;

  compareSubmitting.value = true;
  try {
    if (payload.hasOverrides) {
      await apiRequest(`/api/library/books/${encodeURIComponent(item.resolvedBookId)}`, {
        method: 'PATCH',
        body: payload.overrides
      });
    }

    await apiRequest(`/api/me/imports/${encodeURIComponent(selectedJobId.value)}/report/action`, {
      method: 'POST',
      body: { rowNumber: item.rowNumber, action: 'verify' }
    });

    compareOpen.value = false;
    compareTargetItem.value = null;
    if (payload.hasOverrides) {
      void libraryStore.syncNow();
    }
    uiStore.pushToast(t('profile.importCompareSavedToast', { row: item.rowNumber }), 'success');
    await fetchReport(false);
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    compareSubmitting.value = false;
  }
}

function openLookupForItem(item: ImportReportItemView, mode: 'replace' | 'add'): void {
  lookupTargetItem.value = item;
  lookupActionMode.value = mode;
  lookupOpen.value = true;
}

async function handleSelectLookupOption(option: PhotoCandidateOption): Promise<void> {
  const item = lookupTargetItem.value;
  if (!item || !selectedJobId.value || !report.value) return;

  lookupSubmitting.value = true;
  try {
    let resolvedBookId: string | null = null;
    if (lookupActionMode.value === 'replace' && item.resolvedBookId) {
      const replaced = await apiRequest<{ ok: true; oldBookId: string; book: BookView }>(
        `/api/books/${encodeURIComponent(item.resolvedBookId)}/replace`,
        {
          method: 'POST',
          body: { targetIsbn13: option.isbn13 },
          timeoutMs: 45000
        }
      );
      resolvedBookId = replaced.book?.id ?? null;
    } else {
      const resolved = await apiRequest<{
        ok: true;
        results: Array<{ found: boolean; book: BookView | null }>;
      }>('/api/books/resolve-isbn', {
        method: 'POST',
        body: {
          isbns: [option.isbn13],
          channel: 'import',
          action: report.value.defaultStatus
        },
        timeoutMs: 45000
      });
      resolvedBookId = resolved.results[0]?.book?.id ?? null;
    }

    if (!resolvedBookId) {
      uiStore.pushToast(t('book.notFound'), 'warning');
      return;
    }

    await apiRequest(`/api/me/imports/${encodeURIComponent(selectedJobId.value)}/report/action`, {
      method: 'POST',
      body: {
        rowNumber: item.rowNumber,
        action: 'resolve',
        resolvedBookId,
        resolvedIsbn13: option.isbn13
      }
    });

    lookupOpen.value = false;
    lookupTargetItem.value = null;
    void libraryStore.syncNow();
    uiStore.pushToast(
      lookupActionMode.value === 'replace'
        ? t('profile.importReportReplacedToast', { row: item.rowNumber })
        : t('profile.importReportAddedToast', { row: item.rowNumber }),
      'success'
    );
    await fetchReport(false);
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    lookupSubmitting.value = false;
  }
}

function handleCreateManualFromLookup(hints: BookLookupHints): void {
  const item = lookupTargetItem.value;
  if (!item || !selectedJobId.value || !report.value) return;

  const seriesName = (hints.series ?? item.input.series ?? '').trim();
  const volRaw = (hints.volumeNumber ?? item.input.volumeNumber ?? '').trim();
  const rawTitle = (hints.title ?? item.input.title ?? '').trim();
  const title = rawTitle || (seriesName ? (volRaw ? `${seriesName} — Tome ${volRaw}` : seriesName) : '');
  const authors = parseLookupAuthors(hints.author ?? item.input.author);
  const publisher = (hints.publisher ?? item.input.publisher ?? '').trim() || null;
  const isbn13 = (hints.isbn ?? item.input.isbn ?? '').trim();

  manualCreateInitial.value = {
    isbn13,
    title,
    seriesName: seriesName || null,
    volumeNumber: volRaw,
    authors,
    publisher,
    publishYear: item.input.publishYear ?? null,
    oneShot: !seriesName,
    expandSeries: Boolean(seriesName),
    isIntegral: Boolean(item.input.isIntegral),
    includedVolumes: [...(item.input.includedVolumes ?? [])],
    ownershipStatus: report.value.defaultStatus
  };
  manualCreateTargetItem.value = item;
  manualCreateActionMode.value = lookupActionMode.value;
  lookupOpen.value = false;
  manualCreateOpen.value = true;
}

async function handleManualBookCreated(book: BookView): Promise<void> {
  const target = manualCreateTargetItem.value;
  const actionMode = manualCreateActionMode.value;
  const jobId = selectedJobId.value;
  const fallbackIsbn = manualCreateInitial.value?.isbn13 || undefined;

  manualCreateOpen.value = false;
  manualCreateTargetItem.value = null;
  lookupTargetItem.value = null;

  if (!target || !jobId) {
    void libraryStore.syncNow({ forceFullPull: true });
    return;
  }

  try {
    if (actionMode === 'replace' && target.resolvedBookId && target.resolvedBookId !== book.id) {
      await apiRequest('/api/library/books/batch-status', {
        method: 'POST',
        body: {
          bookIds: [target.resolvedBookId],
          status: 'none'
        }
      });
    }

    await apiRequest(`/api/me/imports/${encodeURIComponent(jobId)}/report/action`, {
      method: 'POST',
      body: {
        rowNumber: target.rowNumber,
        action: 'resolve',
        resolvedBookId: book.id,
        resolvedIsbn13: book.primaryIsbn13 ?? fallbackIsbn
      }
    });

    void libraryStore.syncNow({ forceFullPull: true });
    uiStore.pushToast(t('profile.importReportManualCreatedToast', { row: target.rowNumber }), 'success');
    await fetchReport(false);
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  }
}

const aiRescueStarting = ref(false);
const aiRescueStopping = ref(false);

const activeRescueJobForSelected = computed<BackgroundJobView | null>(() => {
  const job = jobsStore.activeImportAiRescueJob;
  if (!job) return null;
  const res = job.result as Partial<ImportAiRescueJobResultPayload> | null;
  if (res?.parentJobId && selectedJobId.value && res.parentJobId !== selectedJobId.value) return null;
  return job;
});

const latestRescueResultForSelected = computed<ImportAiRescueJobResultPayload | null>(() => {
  const job = jobsStore.latestImportAiRescueJob;
  if (!job || job.status === 'pending' || job.status === 'running') return null;
  const res = job.result as ImportAiRescueJobResultPayload | null;
  if (!res || res.parentJobId !== selectedJobId.value) return null;
  return res;
});

const aiRescueQuotaInfo = computed(() => {
  const meta = report.value?.aiRescue;
  const batchSize = meta?.batchSize ?? 5;
  const failedCount = report.value?.summary.failedCount ?? 0;
  const targetPoolCount = meta && meta.eligibleCount > 0 ? meta.eligibleCount : failedCount;
  const isRetryAll = Boolean(meta && meta.eligibleCount === 0 && failedCount > 0);
  const remaining = authStore.profile?.aiQuota.remaining ?? 0;
  const limit = authStore.profile?.aiQuota.limit ?? 5;
  const isAdmin = authStore.isAdmin;
  const maxBatches = isAdmin ? 30 : Math.max(0, remaining);
  const maxBooks = Math.min(targetPoolCount, maxBatches * batchSize);
  const credits = Math.ceil(maxBooks / batchSize);
  return {
    configured: Boolean(meta?.configured),
    batchSize,
    targetPoolCount,
    isRetryAll,
    remaining,
    limit,
    isAdmin,
    maxBooks,
    credits,
    quotaExhausted: !isAdmin && remaining <= 0
  };
});

async function handleStartAiRescue(): Promise<void> {
  if (!selectedJobId.value || aiRescueStarting.value || activeRescueJobForSelected.value) return;
  if (aiRescueQuotaInfo.value.quotaExhausted) {
    uiStore.pushToast(
      t('profile.importReportAiRescueQuotaExhausted', { limit: aiRescueQuotaInfo.value.limit }),
      'danger'
    );
    return;
  }
  aiRescueStarting.value = true;
  try {
    const res = await apiRequest<{
      ok: true;
      job: BackgroundJobView;
      targetCount: number;
      estimatedBatches: number;
    }>(`/api/me/imports/${encodeURIComponent(selectedJobId.value)}/ai-rescue`, {
      method: 'POST',
      body: { retryAlreadyTried: aiRescueQuotaInfo.value.isRetryAll }
    });
    jobsStore.upsertJob(res.job);
    uiStore.pushToast(t('profile.importReportAiRescueStartedToast', { count: res.targetCount }), 'info');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    aiRescueStarting.value = false;
  }
}

async function handleStopAiRescue(): Promise<void> {
  const job = activeRescueJobForSelected.value;
  if (!job || aiRescueStopping.value) return;
  aiRescueStopping.value = true;
  try {
    await jobsStore.cancelJob(job.id, 'keep_processed');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    aiRescueStopping.value = false;
  }
}

watch(
  () => {
    const j = jobsStore.latestImportAiRescueJob;
    return j ? `${j.id}:${j.status}:${j.progressDone}` : '';
  },
  (sig, prevSig) => {
    if (!sig || sig === prevSig) return;
    const j = jobsStore.latestImportAiRescueJob;
    if (!j) return;
    const res = j.result as Partial<ImportAiRescueJobResultPayload> | null;
    if (res?.parentJobId && res.parentJobId !== selectedJobId.value) return;
    if (j.status === 'done' || j.status === 'cancelled' || j.status === 'error') {
      void fetchReport(false);
      void authStore.initSession();
    } else if (j.status === 'running' && j.progressDone > 0) {
      void fetchReport(false);
    }
  }
);

watch(
  () => [props.latestJobId, props.latestJobStatus] as const,
  ([jobId, status]) => {
    if (status === 'done' && jobId) {
      void loadHistory(jobId);
    }
  }
);

onMounted(() => {
  void loadHistory(props.latestJobStatus === 'done' ? props.latestJobId : null);
});
</script>

<template>
  <section v-if="history.length > 0 && report" id="import-report" class="ds-stack import-report">
    <div class="ds-row ds-row--between import-report__header">
      <div>
        <h3 class="import-report__title">{{ t('profile.importReportTitle') }}</h3>
        <p class="ds-text-muted import-report__subtitle">
          {{ report.filename }} · {{ report.summary.totalRows }} ligne(s)
          <template v-if="report.summary.skippedCount > 0">
            · {{ t('profile.importReportSkippedHint', { count: report.summary.skippedCount }) }}
          </template>
        </p>
      </div>

      <div v-if="history.length > 1" class="import-report__selector">
        <label class="ds-sr-only" for="import-report-job-select">{{ t('profile.importReportSelectLabel') }}</label>
        <select
          id="import-report-job-select"
          v-model="selectedJobId"
          class="ds-input"
          @change="handleJobChange"
        >
          <option v-for="entry in history" :key="entry.jobId" :value="entry.jobId">
            {{ entry.filename }} ({{ new Date(entry.createdAt).toLocaleDateString('fr-FR') }})
          </option>
        </select>
      </div>
    </div>

    <!-- 3 compteurs cliquables : Succès certains / Doutes / Échecs -->
    <div class="import-report__tabs" role="tablist">
      <button
        type="button"
        role="tab"
        class="import-report__tab import-report__tab--certain"
        :class="{ 'import-report__tab--active': activeBucket === 'certain' }"
        :aria-selected="activeBucket === 'certain'"
        @click="selectBucket('certain')"
      >
        <CheckCircle2 :size="18" aria-hidden="true" />
        <span class="import-report__tab-count">{{ report.summary.certainCount }}</span>
        <span class="import-report__tab-label">{{ t('profile.importReportTabCertain') }}</span>
      </button>

      <button
        type="button"
        role="tab"
        class="import-report__tab import-report__tab--doubt"
        :class="{ 'import-report__tab--active': activeBucket === 'doubt' }"
        :aria-selected="activeBucket === 'doubt'"
        @click="selectBucket('doubt')"
      >
        <AlertTriangle :size="18" aria-hidden="true" />
        <span class="import-report__tab-count">{{ report.summary.doubtCount }}</span>
        <span class="import-report__tab-label">{{ t('profile.importReportTabDoubt') }}</span>
      </button>

      <button
        type="button"
        role="tab"
        class="import-report__tab import-report__tab--failed"
        :class="{ 'import-report__tab--active': activeBucket === 'failed' }"
        :aria-selected="activeBucket === 'failed'"
        @click="selectBucket('failed')"
      >
        <XCircle :size="18" aria-hidden="true" />
        <span class="import-report__tab-count">{{ report.summary.failedCount }}</span>
        <span class="import-report__tab-label">{{ t('profile.importReportTabFailed') }}</span>
      </button>
    </div>

    <!-- Recherche + Export CSV -->
    <div class="import-report__toolbar">
      <form class="ds-row import-report__search-form" @submit.prevent="handleSearchSubmit">
        <input
          v-model="searchQuery"
          type="search"
          class="ds-input import-report__search-input"
          :placeholder="t('profile.importReportSearchPlaceholder')"
        />
        <button type="submit" class="ds-btn ds-btn--sm">
          <Search :size="15" aria-hidden="true" />
          <span>{{ t('app.search') }}</span>
        </button>
      </form>

      <div class="ds-row import-report__exports">
        <button
          v-if="report.summary.doubtCount + report.summary.failedCount > 0"
          type="button"
          class="ds-btn ds-btn--sm"
          @click="downloadCsv('issues')"
        >
          <Download :size="15" aria-hidden="true" />
          <span>{{ t('profile.importReportExportIssuesBtn') }}</span>
        </button>
        <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="downloadCsv('all')">
          <Download :size="15" aria-hidden="true" />
          <span>{{ t('profile.importReportExportAllBtn') }}</span>
        </button>
      </div>
    </div>

    <!-- Rattrapage IA Web (onglet Échecs ou job actif) -->
    <div
      v-if="
        aiRescueQuotaInfo.configured &&
        (activeBucket === 'failed' || activeRescueJobForSelected) &&
        (report.summary.failedCount > 0 || activeRescueJobForSelected || latestRescueResultForSelected)
      "
      class="ds-panel import-report__ai-rescue"
    >
      <div class="ds-row ds-row--between import-report__ai-rescue-head">
        <div class="ds-row import-report__ai-rescue-title-row">
          <Sparkles :size="17" aria-hidden="true" />
          <strong>{{ t('profile.importReportAiRescueTitle') }}</strong>
        </div>

        <button
          v-if="activeRescueJobForSelected"
          type="button"
          class="ds-btn ds-btn--danger ds-btn--sm"
          :disabled="aiRescueStopping"
          @click="handleStopAiRescue"
        >
          <Square :size="13" aria-hidden="true" />
          <span>{{ t('profile.importReportAiRescueStopBtn') }}</span>
        </button>

        <button
          v-else-if="report.summary.failedCount > 0"
          type="button"
          class="ds-btn ds-btn--primary ds-btn--sm"
          :disabled="aiRescueStarting || aiRescueQuotaInfo.quotaExhausted"
          @click="handleStartAiRescue"
        >
          <Sparkles :size="14" aria-hidden="true" />
          <span>
            {{
              aiRescueQuotaInfo.isRetryAll
                ? t('profile.importReportAiRescueRetryBtn', { count: aiRescueQuotaInfo.targetPoolCount })
                : t('profile.importReportAiRescueBtn', { count: aiRescueQuotaInfo.targetPoolCount })
            }}
          </span>
        </button>
      </div>

      <p class="ds-text-muted import-report__ai-rescue-desc">
        {{ t('profile.importReportAiRescueDesc', { batchSize: aiRescueQuotaInfo.batchSize }) }}
      </p>

      <div v-if="activeRescueJobForSelected" class="ds-stack--sm">
        <p class="import-report__ai-rescue-progress-text">
          {{
            t('profile.importReportAiRescueRunning', {
              done: activeRescueJobForSelected.progressDone,
              total: activeRescueJobForSelected.progressTotal,
              rescued: (activeRescueJobForSelected.result as Partial<ImportAiRescueJobResultPayload> | null)?.rescuedCount ?? 0
            })
          }}
        </p>
        <div class="import-report__ai-rescue-bar" role="progressbar"
          :aria-valuenow="activeRescueJobForSelected.progressDone"
          :aria-valuemax="Math.max(1, activeRescueJobForSelected.progressTotal)"
        >
          <div
            class="import-report__ai-rescue-bar-fill"
            :style="{
              width: `${Math.min(100, Math.round((activeRescueJobForSelected.progressDone / Math.max(1, activeRescueJobForSelected.progressTotal)) * 100))}%`
            }"
          />
        </div>
      </div>

      <template v-else>
        <p v-if="report.summary.failedCount > 0" class="ds-text-muted import-report__ai-rescue-hint">
          <template v-if="aiRescueQuotaInfo.quotaExhausted">
            {{ t('profile.importReportAiRescueQuotaExhausted', { limit: aiRescueQuotaInfo.limit }) }}
          </template>
          <template v-else-if="aiRescueQuotaInfo.isAdmin">
            {{
              t('profile.importReportAiRescueAdminHint', {
                maxBooks: aiRescueQuotaInfo.maxBooks,
                batchSize: aiRescueQuotaInfo.batchSize
              })
            }}
          </template>
          <template v-else>
            {{
              t('profile.importReportAiRescueQuotaHint', {
                maxBooks: aiRescueQuotaInfo.maxBooks,
                credits: aiRescueQuotaInfo.credits,
                remaining: aiRescueQuotaInfo.remaining,
                limit: aiRescueQuotaInfo.limit
              })
            }}
          </template>
        </p>

        <div v-if="latestRescueResultForSelected" class="ds-stack--sm import-report__ai-rescue-summary">
          <p>
            {{
              t('profile.importReportAiRescueDoneSummary', {
                rescued: latestRescueResultForSelected.rescuedCount,
                certain: latestRescueResultForSelected.certainRescuedCount,
                doubt: latestRescueResultForSelected.doubtRescuedCount,
                rejected: latestRescueResultForSelected.rejectedCount,
                notFound: latestRescueResultForSelected.notFoundCount
              })
            }}
            <template v-if="latestRescueResultForSelected.stoppedByQuota">
              — {{ t('profile.importReportAiRescueStoppedQuota') }}
            </template>
            <template v-else-if="latestRescueResultForSelected.stoppedByGlobalBudget">
              — {{ t('profile.importReportAiRescueStoppedGlobalBudget') }}
            </template>
          </p>
          <p
            v-if="
              (latestRescueResultForSelected.pass1RescuedCount ?? 0) > 0 ||
              (latestRescueResultForSelected.pass2RescuedCount ?? 0) > 0 ||
              (latestRescueResultForSelected.searchQueriesUsed ?? 0) > 0
            "
            class="ds-text-muted import-report__ai-rescue-hint"
          >
            {{
              t('profile.importReportAiRescuePassBreakdown', {
                pass1: latestRescueResultForSelected.pass1RescuedCount ?? 0,
                pass2: latestRescueResultForSelected.pass2RescuedCount ?? 0,
                queries: latestRescueResultForSelected.searchQueriesUsed ?? 0
              })
            }}
          </p>
          <p
            v-if="latestRescueResultForSelected.searchGroundingSkippedReason === 'provider_quota_or_free_tier'"
            class="ds-text-muted import-report__ai-rescue-hint"
          >
            {{ t('profile.importReportAiRescueSearchFallbackFreeTier') }}
          </p>
          <p
            v-else-if="latestRescueResultForSelected.searchGroundingSkippedReason === 'global_cap_reached'"
            class="ds-text-muted import-report__ai-rescue-hint"
          >
            {{ t('profile.importReportAiRescueSearchFallbackCap') }}
          </p>
          <p v-else-if="latestRescueResultForSelected.errorMessage" class="ds-text-muted import-report__ai-rescue-hint">
            {{ latestRescueResultForSelected.errorMessage }}
          </p>
        </div>
      </template>
    </div>

    <!-- Liste paginée des lignes -->
    <div v-if="loading" class="ds-panel ds-text-muted">{{ t('app.loading') }}</div>

    <div v-else-if="report.items.length === 0" class="ds-panel ds-text-muted">
      {{ searchQuery.trim() ? t('profile.importReportEmptySearch') : t('profile.importReportEmptyBucket') }}
    </div>

    <div v-else class="ds-stack--sm">
      <article v-for="item in report.items" :key="item.rowNumber" class="ds-panel import-report__card">
        <div class="ds-row ds-row--between import-report__card-head">
          <div class="ds-row import-report__badges">
            <span class="import-report__row-pill">{{ t('profile.importReportRowLabel', { row: item.rowNumber }) }}</span>
            <span v-if="item.verified" class="ds-badge ds-badge--accent">
              {{ t('profile.importReportVerifiedBadge') }}
            </span>
            <span
              v-for="reason in item.doubtReasons"
              :key="reason"
              class="import-report__reason-badge"
            >
              <AlertTriangle :size="12" aria-hidden="true" />
              <span>{{ doubtReasonLabel(reason) }}</span>
            </span>
            <span v-if="item.missingCover" class="ds-badge">
              {{ t('profile.importReportMissingCoverBadge') }}
            </span>
            <span v-if="item.bucket === 'failed'" class="import-report__fail-badge">
              <XCircle :size="12" aria-hidden="true" />
              <span>
                {{
                  item.unmatchedReason === 'catalog_not_found'
                    ? t('profile.importReportFail_catalog_not_found')
                    : t('profile.importReportFail_isbn_not_found')
                }}
              </span>
            </span>
          </div>

          <div class="ds-row import-report__actions">
            <router-link
              v-if="item.resolvedBookId && item.bucket === 'certain'"
              :to="`/book/${encodeURIComponent(item.resolvedBookId)}`"
              class="ds-btn ds-btn--ghost ds-btn--sm"
            >
              <ExternalLink :size="14" aria-hidden="true" />
              <span>{{ t('profile.importReportActionOpen') }}</span>
            </router-link>

            <button
              v-if="item.bucket === 'doubt' && item.resolvedBookId && item.matched"
              type="button"
              class="ds-btn ds-btn--primary ds-btn--sm"
              :disabled="busyRowNumber === item.rowNumber"
              @click="openCompareForItem(item)"
            >
              <SlidersHorizontal :size="14" aria-hidden="true" />
              <span>{{ t('profile.importReportActionCompareEdit') }}</span>
            </button>

            <button
              v-if="item.bucket === 'doubt'"
              type="button"
              class="ds-btn ds-btn--sm"
              :disabled="busyRowNumber === item.rowNumber"
              @click="handleVerifyRow(item)"
            >
              <Check :size="14" aria-hidden="true" />
              <span>{{ t('profile.importReportActionVerify') }}</span>
            </button>

            <button
              v-if="item.bucket === 'doubt' && item.resolvedBookId"
              type="button"
              class="ds-btn ds-btn--ghost ds-btn--sm"
              :disabled="busyRowNumber === item.rowNumber"
              @click="openLookupForItem(item, 'replace')"
            >
              <RefreshCw :size="14" aria-hidden="true" />
              <span>{{ t('profile.importReportActionReplace') }}</span>
            </button>

            <button
              v-if="item.bucket === 'failed'"
              type="button"
              class="ds-btn ds-btn--primary ds-btn--sm"
              :disabled="busyRowNumber === item.rowNumber"
              @click="openLookupForItem(item, 'add')"
            >
              <Search :size="14" aria-hidden="true" />
              <span>{{ t('profile.importReportActionSearchAdd') }}</span>
            </button>
          </div>
        </div>

        <div class="import-report__compare" :class="{ 'import-report__compare--single': item.bucket === 'failed' }">
          <div class="import-report__side">
            <span class="import-report__side-label">{{ t('profile.importReportColInput') }}</span>
            <p class="import-report__side-text">{{ formatInputLine(item) }}</p>
          </div>

          <div v-if="item.matched" class="import-report__side import-report__side--matched">
            <img
              v-if="item.matched.coverUrl"
              :src="item.matched.coverUrl"
              :alt="item.matched.title"
              class="import-report__thumb"
              loading="lazy"
            />
            <div class="import-report__side-body">
              <span class="import-report__side-label">{{ t('profile.importReportColMatched') }}</span>
              <p class="import-report__side-text">{{ formatMatchedLine(item) }}</p>
            </div>
          </div>
        </div>
      </article>
    </div>

    <PaginationBar
      :page="report.page"
      :total-pages="totalPages"
      :page-size="report.pageSize"
      :total-items="report.totalFiltered"
      @update:page="handlePageChange"
      @update:page-size="handlePageSizeChange"
    />

    <ImportCompareModal
      :open="compareOpen"
      :item="compareTargetItem"
      :busy="compareSubmitting"
      @close="compareOpen = false"
      @save="handleSaveCompareChoices"
    />

    <BookLookupModal
      :open="lookupOpen"
      mode="pick"
      :title="
        lookupActionMode === 'replace'
          ? t('profile.importReportReplaceModalTitle')
          : t('profile.importReportAddModalTitle')
      "
      :description="
        lookupActionMode === 'replace'
          ? t('profile.importReportReplaceModalDesc')
          : t('profile.importReportAddModalDesc')
      "
      :prefill-hints="lookupFileHints"
      :allow-manual-create="true"
      :busy="lookupSubmitting"
      @close="lookupOpen = false"
      @select-option="handleSelectLookupOption"
      @create-manual="handleCreateManualFromLookup"
    />

    <BookCreateModal
      :open="manualCreateOpen"
      :title="t('profile.importCreateManualModalTitle', { row: manualCreateTargetItem?.rowNumber ?? 0 })"
      :hint="t('profile.importCreateManualModalHint')"
      :initial="manualCreateInitial"
      id-prefix="import-create"
      @close="manualCreateOpen = false"
      @created="handleManualBookCreated"
    />
  </section>
</template>

<style scoped>
.import-report {
  border-top: 1px solid var(--border-subtle);
  padding-top: var(--space-4);
}

.import-report__title {
  margin: 0;
}

.import-report__subtitle {
  margin: 2px 0 0;
  font-size: 0.85rem;
}

.import-report__selector {
  min-width: 210px;
}

.import-report__tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--space-2);
}

.import-report__tab {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: var(--space-3) var(--space-2);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  color: var(--text-primary);
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, transform 0.12s ease;
}

.import-report__tab-count {
  font-size: 1.35rem;
  font-weight: 800;
  line-height: 1.1;
}

.import-report__tab-label {
  font-size: 0.78rem;
  font-weight: 600;
  text-align: center;
}

.import-report__tab--certain.import-report__tab--active {
  background: var(--status-owned-bg);
  color: var(--status-owned-text);
  border-color: var(--status-owned-text);
}

.import-report__tab--doubt.import-report__tab--active {
  background: var(--status-wish-bg);
  color: var(--status-wish-text);
  border-color: var(--status-wish-text);
}

.import-report__tab--failed.import-report__tab--active {
  background: var(--status-lent-bg);
  color: var(--status-lent-text);
  border-color: var(--status-lent-text);
}

.import-report__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}

.import-report__search-form {
  flex: 1 1 240px;
}

.import-report__search-input {
  flex: 1;
  min-width: 160px;
}

.import-report__exports {
  flex-wrap: wrap;
}

.import-report__card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.import-report__card-head {
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.import-report__badges,
.import-report__actions {
  flex-wrap: wrap;
  gap: var(--space-1);
}

.import-report__row-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: var(--radius-pill);
  font-size: 0.78rem;
  font-weight: 800;
  background: var(--bg-elevated);
  border: 1px solid var(--border-strong);
  color: var(--text-primary);
}

.import-report__reason-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: var(--radius-pill);
  font-size: 0.76rem;
  font-weight: 700;
  background: var(--status-wish-bg);
  color: var(--status-wish-text);
}

.import-report__fail-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: var(--radius-pill);
  font-size: 0.76rem;
  font-weight: 700;
  background: var(--status-lent-bg);
  color: var(--status-lent-text);
}

.import-report__compare {
  display: grid;
  grid-template-columns: 1fr;
  gap: var(--space-2);
}

@media (min-width: 680px) {
  .import-report__compare:not(.import-report__compare--single) {
    grid-template-columns: 1fr 1fr;
  }
}

.import-report__side {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
}

.import-report__side--matched {
  flex-direction: row;
  align-items: flex-start;
  gap: var(--space-2);
}

.import-report__side-body {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.import-report__side-label {
  font-size: 0.72rem;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
}

.import-report__side-text {
  margin: 0;
  font-size: 0.88rem;
  color: var(--text-primary);
  word-break: break-word;
}

.import-report__thumb {
  width: 36px;
  height: 52px;
  object-fit: cover;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.import-report__ai-rescue {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  border-color: var(--accent-border);
  background: var(--bg-elevated);
}

.import-report__ai-rescue-head {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.import-report__ai-rescue-title-row {
  gap: var(--space-2);
  color: var(--accent);
}

.import-report__ai-rescue-desc,
.import-report__ai-rescue-hint,
.import-report__ai-rescue-progress-text,
.import-report__ai-rescue-summary {
  margin: 0;
  font-size: 0.86rem;
}

.import-report__ai-rescue-summary {
  color: var(--text-primary);
  font-weight: 600;
}

.import-report__ai-rescue-bar {
  width: 100%;
  height: 8px;
  border-radius: var(--radius-pill);
  background: var(--border-subtle);
  overflow: hidden;
}

.import-report__ai-rescue-bar-fill {
  height: 100%;
  border-radius: var(--radius-pill);
  background: var(--accent);
  transition: width 0.25s ease;
}
</style>
