<!-- src/client/views/ReleasesView.vue -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { RefreshCw } from '@lucide/vue';
import BookCard from '../components/books/BookCard.vue';
import BatchActionBar from '../components/books/BatchActionBar.vue';
import ListControlBar from '../components/base/ListControlBar.vue';
import PaginationBar from '../components/base/PaginationBar.vue';
import { apiRequest, ApiClientError } from '../api/client';
import { useLibraryStore } from '../stores/library.store';
import { useAuthStore } from '../stores/auth.store';
import { useJobsStore } from '../stores/jobs.store';
import { useUiStore } from '../stores/ui.store';
import { filterEligibleBooksForBatchAction, type BatchActionType } from '../../shared/bibliographic/batch-actions.util';
import {
  applyBookListFilters,
  createEmptyListFilters,
  extractFilterFacets,
  type CompositeListFilters
} from '../../shared/bibliographic/list-filter.util';
import type { BackgroundJobView, BookView } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';

interface ReleaseAlertItem {
  alertId: string;
  seriesId: string;
  seriesName: string;
  detectedAt: string;
  book: BookView;
}

const router = useRouter();
const libraryStore = useLibraryStore();
const authStore = useAuthStore();
const jobsStore = useJobsStore();
const uiStore = useUiStore();

const loading = ref(true);
const submittingCheck = ref(false);
const trackedJobId = ref<string | null>(null);
const alerts = ref<ReleaseAlertItem[]>([]);
const filters = ref<CompositeListFilters>(createEmptyListFilters());
const sortBy = ref<'dateDesc' | 'dateAsc' | 'alphaAsc' | 'alphaDesc'>('dateDesc');
const page = ref(1);
const pageSize = ref(20);
const selectedBookIds = computed(() => new Set(libraryStore.releasesSelectedBookIds));
let fallbackPollTimer: ReturnType<typeof setInterval> | null = null;

const activeCheckJob = computed(() => jobsStore.activeReleasesCheckJob);
const checking = computed(() => submittingCheck.value || Boolean(activeCheckJob.value));

const checkProgressPercent = computed(() => {
  const job = activeCheckJob.value;
  if (!job || job.progressTotal <= 0) return 0;
  return Math.min(100, Math.round((job.progressDone / job.progressTotal) * 100));
});

const checkCurrentSeriesName = computed(() => {
  const res = activeCheckJob.value?.result;
  if (res && typeof res === 'object' && typeof (res as { currentSeriesName?: unknown }).currentSeriesName === 'string') {
    return (res as { currentSeriesName: string }).currentSeriesName;
  }
  return '';
});

function stopFallbackPolling(): void {
  if (fallbackPollTimer) {
    clearInterval(fallbackPollTimer);
    fallbackPollTimer = null;
  }
}

function ensureFallbackPolling(): void {
  if (fallbackPollTimer) return;
  fallbackPollTimer = setInterval(() => {
    if (!jobsStore.isStreamConnected && activeCheckJob.value) {
      void jobsStore.refreshJobs();
    } else if (!activeCheckJob.value) {
      stopFallbackPolling();
    }
  }, 4000);
}

const sortOptions = computed(() => [
  { value: 'dateDesc', label: t('releases.sortDateDesc') },
  { value: 'dateAsc', label: t('releases.sortDateAsc') },
  { value: 'alphaAsc', label: t('releases.sortAlphaAsc') },
  { value: 'alphaDesc', label: t('releases.sortAlphaDesc') }
]);

const facets = computed(() =>
  extractFilterFacets(
    alerts.value.map((a) => a.book),
    authStore.profile?.defaultGenres ?? []
  )
);

function syncUnreadCount(count: number): void {
  if (authStore.profile) {
    authStore.profile = { ...authStore.profile, unreadAlertsCount: count };
  }
}

async function loadAlerts(): Promise<void> {
  loading.value = true;
  try {
    const res = await apiRequest<{ ok: true; alerts: ReleaseAlertItem[] }>('/api/releases');
    alerts.value = res.alerts;
    syncUnreadCount(res.alerts.length);
  } finally {
    loading.value = false;
  }
}

async function handleCheckNow(): Promise<void> {
  if (checking.value) return;
  submittingCheck.value = true;
  try {
    const res = await apiRequest<{ ok: true; job: BackgroundJobView; alreadyRunning: boolean }>(
      '/api/releases/check',
      { method: 'POST' }
    );
    trackedJobId.value = res.job.id;
    jobsStore.upsertJob(res.job);
    const current = jobsStore.jobs.find((j) => j.id === res.job.id) ?? res.job;
    if (current.status === 'done') {
      trackedJobId.value = null;
      const outcome =
        current.result && typeof current.result === 'object'
          ? (current.result as { newAlertsCount?: number })
          : null;
      await loadAlerts();
      uiStore.pushToast(t('releases.checkedToast', { count: outcome?.newAlertsCount ?? 0 }), 'success');
    } else if (current.status === 'error') {
      trackedJobId.value = null;
      uiStore.pushToast(current.errorMessage || t('releases.checkErrorToast'), 'danger');
    } else {
      ensureFallbackPolling();
      if (res.alreadyRunning) {
        uiStore.pushToast(t('releases.checkAlreadyRunningToast'), 'info');
      }
    }
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    submittingCheck.value = false;
  }
}

watch(
  () => {
    const job = trackedJobId.value
      ? jobsStore.jobs.find((j) => j.id === trackedJobId.value) ?? jobsStore.latestReleasesCheckJob
      : jobsStore.latestReleasesCheckJob;
    return job ? `${job.id}:${job.status}` : '';
  },
  async (nextKey, prevKey) => {
    if (!nextKey || nextKey === prevKey) return;
    const job = trackedJobId.value
      ? jobsStore.jobs.find((j) => j.id === trackedJobId.value) ?? jobsStore.latestReleasesCheckJob
      : jobsStore.latestReleasesCheckJob;
    if (!job) return;

    if (job.status === 'pending' || job.status === 'running') {
      trackedJobId.value = job.id;
      ensureFallbackPolling();
      return;
    }

    if (trackedJobId.value === job.id) {
      stopFallbackPolling();
      trackedJobId.value = null;
      if (job.status === 'done') {
        const res =
          job.result && typeof job.result === 'object'
            ? (job.result as { newAlertsCount?: number })
            : null;
        await loadAlerts();
        uiStore.pushToast(t('releases.checkedToast', { count: res?.newAlertsCount ?? 0 }), 'success');
      } else if (job.status === 'error') {
        uiStore.pushToast(job.errorMessage || t('releases.checkErrorToast'), 'danger');
      }
    }
  }
);

async function dismissOne(alertId: string): Promise<void> {
  await apiRequest('/api/releases/dismiss', { method: 'POST', body: { alertId } });
  alerts.value = alerts.value.filter((a) => a.alertId !== alertId);
  syncUnreadCount(alerts.value.length);
  uiStore.pushToast(t('releases.dismissedToast'), 'info');
}

async function dismissAll(): Promise<void> {
  await apiRequest('/api/releases/dismiss', { method: 'POST', body: { all: true } });
  alerts.value = [];
  libraryStore.releasesSelectedBookIds = [];
  syncUnreadCount(0);
  uiStore.pushToast(t('releases.dismissedToast'), 'info');
}

const filteredAlerts = computed(() => {
  const matchedBookIds = new Set(
    applyBookListFilters(
      alerts.value.map((a) => a.book),
      filters.value
    ).map((b) => b.id)
  );
  const list = alerts.value.filter((a) => matchedBookIds.has(a.book.id));

  return [...list].sort((a, b) => {
    if (sortBy.value === 'dateAsc') return a.detectedAt.localeCompare(b.detectedAt);
    if (sortBy.value === 'alphaAsc') return a.book.title.localeCompare(b.book.title, 'fr');
    if (sortBy.value === 'alphaDesc') return b.book.title.localeCompare(a.book.title, 'fr');
    return b.detectedAt.localeCompare(a.detectedAt);
  });
});

const totalPages = computed(() => Math.max(1, Math.ceil(filteredAlerts.value.length / pageSize.value)));

watch([filters, sortBy], () => {
  page.value = 1;
}, { deep: true });

watch(pageSize, (nextSize, prevSize) => {
  if (!prevSize || nextSize === prevSize) return;
  const firstIndex = Math.max(0, (page.value - 1) * prevSize);
  page.value = Math.max(1, Math.floor(firstIndex / nextSize) + 1);
});

const paginatedAlerts = computed(() => {
  const start = (page.value - 1) * pageSize.value;
  return filteredAlerts.value.slice(start, start + pageSize.value);
});

const selectedBooks = computed(() =>
  alerts.value.map((a) => a.book).filter((b) => selectedBookIds.value.has(b.id))
);

function toggleSelect(bookId: string): void {
  const next = new Set(libraryStore.releasesSelectedBookIds);
  if (next.has(bookId)) next.delete(bookId);
  else next.add(bookId);
  libraryStore.releasesSelectedBookIds = Array.from(next);
}

function toggleSelectAllPage(): void {
  const pageIds = paginatedAlerts.value.map((a) => a.book.id);
  const allSelected = pageIds.length > 0 && pageIds.every((id) => selectedBookIds.value.has(id));
  const next = new Set(libraryStore.releasesSelectedBookIds);
  if (allSelected) {
    for (const id of pageIds) next.delete(id);
  } else {
    for (const id of pageIds) next.add(id);
  }
  libraryStore.releasesSelectedBookIds = Array.from(next);
}

async function handleBatchAction(action: BatchActionType): Promise<void> {
  const eligible = filterEligibleBooksForBatchAction(selectedBooks.value, action);
  if (eligible.length === 0) return;
  if (action === 'ADD_OWNED' || action === 'ADD_WISH') {
    await libraryStore.applyBatchStatus({
      bookIds: eligible.map((b) => b.id),
      status: action === 'ADD_OWNED' ? 'owned' : 'wish'
    });
    libraryStore.releasesSelectedBookIds = [];
    uiStore.pushToast(t('batch.statusUpdatedToast'), 'success');
    await loadAlerts();
  }
}

function openBook(bookId: string): void {
  libraryStore.setNavigationList(filteredAlerts.value.map((a) => a.book.id));
  void router.push(`/book/${encodeURIComponent(bookId)}`);
}

onMounted(async () => {
  await Promise.all([loadAlerts(), jobsStore.refreshJobs()]);
  if (activeCheckJob.value) {
    trackedJobId.value = activeCheckJob.value.id;
    ensureFallbackPolling();
  }
});

onBeforeUnmount(() => {
  stopFallbackPolling();
});
</script>

<template>
  <section class="ds-stack">
    <div class="ds-page-head">
      <h1>{{ t('releases.title') }}</h1>
      <div class="ds-row">
        <button type="button" class="ds-btn ds-btn--primary ds-btn--sm" :disabled="checking" @click="handleCheckNow">
          <RefreshCw :size="15" :class="{ 'releases-spin': checking }" aria-hidden="true" />
          <span>{{ checking ? t('releases.checkingBtn') : t('releases.checkNowBtn') }}</span>
        </button>
        <button
          v-if="alerts.length > 0"
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          @click="dismissAll"
        >
          {{ t('releases.dismissAllBtn') }}
        </button>
      </div>
    </div>

    <div v-if="activeCheckJob" class="ds-card ds-stack releases-progress-card" role="status" aria-live="polite">
      <div class="releases-progress-meta">
        <span>
          {{
            activeCheckJob.progressTotal > 0
              ? t('releases.checkProgress', { done: activeCheckJob.progressDone, total: activeCheckJob.progressTotal })
              : t('releases.checkProgressQueued')
          }}
        </span>
        <span v-if="activeCheckJob.progressTotal > 0" class="ds-text-muted">{{ checkProgressPercent }} %</span>
      </div>
      <div
        class="releases-progress-bar"
        role="progressbar"
        :aria-valuenow="checkProgressPercent"
        aria-valuemin="0"
        aria-valuemax="100"
      >
        <div class="releases-progress-bar__fill" :style="{ width: `${checkProgressPercent}%` }" />
      </div>
      <p v-if="checkCurrentSeriesName" class="ds-text-muted releases-progress-series">
        {{ t('releases.checkProgressSeries', { series: checkCurrentSeriesName }) }}
      </p>
    </div>

    <ListControlBar
      :filters="filters"
      :facets="facets"
      :enabled-facets="['mainCategory', 'genre', 'author', 'publisher', 'series', 'volumeNumber']"
      :placeholder="t('releases.searchPlaceholder')"
      :sort-value="sortBy"
      :sort-options="sortOptions"
      :show-select-all="paginatedAlerts.length > 0"
      @update:filters="(next) => (filters = next)"
      @update:sort-value="(v) => (sortBy = v as 'dateDesc' | 'dateAsc' | 'alphaAsc' | 'alphaDesc')"
      @select-all="toggleSelectAllPage"
    />

    <div v-if="loading" class="ds-card ds-text-muted">{{ t('app.loading') }}</div>
    <div v-else-if="filteredAlerts.length === 0" class="ds-card ds-text-muted">{{ t('releases.empty') }}</div>

    <div v-else class="ds-grid-2">
      <BookCard
        v-for="alert in paginatedAlerts"
        :key="alert.alertId"
        :book="alert.book"
        selectable
        :selected="selectedBookIds.has(alert.book.id)"
        :selection-mode="selectedBookIds.size > 0"
        @toggle-select="toggleSelect"
        @open="openBook"
      >
        <template #actions>
          <button type="button" class="ds-btn ds-btn--ghost ds-btn--sm" @click="dismissOne(alert.alertId)">
            {{ t('releases.dismissOneBtn') }}
          </button>
        </template>
      </BookCard>
    </div>

    <PaginationBar
      :page="page"
      :total-pages="totalPages"
      :page-size="pageSize"
      :total-items="filteredAlerts.length"
      @update:page="(p) => (page = p)"
      @update:page-size="(s) => (pageSize = s)"
    />

    <BatchActionBar
      :selected-books="selectedBooks"
      @action="handleBatchAction"
      @open-genres="() => undefined"
      @clear="libraryStore.releasesSelectedBookIds = []"
    />
  </section>
</template>

<style scoped>
.releases-progress-card {
  gap: var(--space-2);
}

.releases-progress-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  font-size: var(--text-sm);
  font-weight: 500;
}

.releases-progress-bar {
  height: 8px;
  width: 100%;
  border-radius: var(--radius-pill);
  background: var(--bg-elevated);
  overflow: hidden;
}

.releases-progress-bar__fill {
  height: 100%;
  background: var(--accent);
  border-radius: var(--radius-pill);
  transition: width 0.25s ease;
}

.releases-progress-series {
  margin: 0;
  font-size: var(--text-xs);
}

.releases-spin {
  animation: releases-rotate 1s linear infinite;
}

@keyframes releases-rotate {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
