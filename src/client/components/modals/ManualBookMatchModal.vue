<!-- src/client/components/modals/ManualBookMatchModal.vue -->
<!-- Modale 100 % DRY de validation/fusion des livres créés manuellement retrouvés par le CRON nocturne :
     réutilise intégralement ImportCompareModal.vue (comparaison côte à côte champ par champ net/grisé)
     et BookLookupModal.vue (recherche manuelle d'une autre édition). -->
<script setup lang="ts">
import { computed, ref } from 'vue';
import ImportCompareModal from '../import/ImportCompareModal.vue';
import BookLookupModal, { type BookLookupHints } from './BookLookupModal.vue';
import { ApiClientError } from '../../api/client';
import { useLibraryStore } from '../../stores/library.store';
import { useUiStore } from '../../stores/ui.store';
import type { PhotoCandidateOption } from '../../stores/scan.store';
import type {
  ImportReportItemView,
  LibraryBookOverrides,
  ManualBookMatchSuggestionView
} from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const libraryStore = useLibraryStore();
const uiStore = useUiStore();

const busy = ref(false);
const lookupOpen = ref(false);

const currentMatch = computed<ManualBookMatchSuggestionView | null>(
  () => libraryStore.manualMatches[0] ?? null
);

const totalCount = computed(() => libraryStore.manualMatches.length);

const progressLabel = computed(() =>
  totalCount.value > 1 ? t('manualMatch.progressBadge', { current: 1, total: totalCount.value }) : ''
);

// Adaptation pure (DRY) vers le contrat ImportReportItemView attendu par ImportCompareModal.vue
const compareItem = computed<ImportReportItemView | null>(() => {
  const m = currentMatch.value;
  if (!m) return null;
  return {
    rowNumber: 1,
    bucket: 'doubt',
    doubtReasons: [],
    missingCover: !m.candidate.coverUrl,
    verified: false,
    resolutionChannel: 'search_to_isbn',
    unmatchedReason: null,
    input: {
      isbn: m.manualBook.primaryIsbn13,
      title: m.manualBook.title,
      series: m.manualBook.seriesName,
      volumeNumber: m.manualBook.volumeNumber != null ? String(m.manualBook.volumeNumber) : null,
      author: m.manualBook.authors.join(', ') || null,
      publisher: m.manualBook.publisher,
      isIntegral: m.manualBook.isIntegral,
      includedVolumes: m.manualBook.includedVolumes,
      testCategory: null,
      notes: null,
      inputProfile: 'other'
    },
    resolvedBookId: m.manualBook.id,
    resolvedIsbn13: m.candidate.isbn13,
    matched: {
      title: m.candidate.title,
      seriesId: null,
      seriesName: m.candidate.seriesName,
      volumeNumber: m.candidate.volumeNumber,
      isIntegral: m.candidate.isIntegral,
      includedVolumes: m.candidate.includedVolumes,
      authors: m.candidate.authors,
      publisher: m.candidate.publisher,
      mainCategory: m.candidate.mainCategory,
      coverUrl: m.candidate.coverUrl
    }
  };
});

const lookupHints = computed<BookLookupHints | undefined>(() => {
  const m = currentMatch.value;
  if (!m) return undefined;
  return {
    title: m.manualBook.title || undefined,
    series: m.manualBook.seriesName || undefined,
    volumeNumber: m.manualBook.volumeNumber != null ? String(m.manualBook.volumeNumber) : undefined,
    author: m.manualBook.authors.join(', ') || undefined,
    publisher: m.manualBook.publisher || undefined,
    isbn: m.manualBook.primaryIsbn13 || undefined
  };
});

async function handleMerge(payload: { overrides: LibraryBookOverrides; hasOverrides: boolean }): Promise<void> {
  const m = currentMatch.value;
  if (!m) return;
  busy.value = true;
  try {
    const res = await libraryStore.mergeManualMatch(m.manualBookId, {
      targetIsbn13: m.candidate.isbn13,
      overrides: payload.hasOverrides ? payload.overrides : undefined
    });
    uiStore.pushToast(t('manualMatch.mergedToast', { title: res.book.title }), 'success');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    busy.value = false;
  }
}

async function handleReject(): Promise<void> {
  const m = currentMatch.value;
  if (!m) return;
  busy.value = true;
  try {
    await libraryStore.rejectManualMatch(m.manualBookId);
    uiStore.pushToast(t('manualMatch.rejectedToast'), 'info');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    busy.value = false;
  }
}

async function handleMute(): Promise<void> {
  const m = currentMatch.value;
  if (!m) return;
  busy.value = true;
  try {
    await libraryStore.muteManualMatch(m.manualBookId);
    uiStore.pushToast(t('manualMatch.mutedToast', { title: m.manualBook.title }), 'info');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    busy.value = false;
  }
}

function handleOpenLookup(): void {
  lookupOpen.value = true;
}

async function handleLookupSelect(option: PhotoCandidateOption): Promise<void> {
  const m = currentMatch.value;
  if (!m || !option.isbn13) return;
  busy.value = true;
  try {
    const res = await libraryStore.mergeManualMatch(m.manualBookId, {
      targetIsbn13: option.isbn13
    });
    lookupOpen.value = false;
    uiStore.pushToast(t('manualMatch.mergedToast', { title: res.book.title }), 'success');
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <ImportCompareModal
    :open="Boolean(libraryStore.manualMatchModalOpen && currentMatch && !lookupOpen)"
    mode="manual_match"
    :item="compareItem"
    :busy="busy"
    :title-override="t('manualMatch.modalTitle')"
    :subtitle-override="t('manualMatch.modalSubtitle')"
    :left-label="t('manualMatch.manualCol')"
    :right-label="t('manualMatch.catalogCol')"
    :take-all-left-label="t('manualMatch.takeAllManual')"
    :take-all-right-label="t('manualMatch.takeAllCatalog')"
    :left-cover-url="currentMatch?.manualBook.coverUrl ?? null"
    :left-cover-key="currentMatch?.manualBook.coverKey ?? null"
    :save-label="t('manualMatch.mergeBtn')"
    :saving-label="t('manualMatch.mergingBtn')"
    :cancel-label="t('manualMatch.laterBtn')"
    :progress-label="progressLabel"
    @close="libraryStore.closeManualMatchModal()"
    @save="handleMerge"
    @reject="handleReject"
    @lookup="handleOpenLookup"
    @mute="handleMute"
  />

  <BookLookupModal
    :open="Boolean(lookupOpen && currentMatch)"
    mode="pick"
    :title="t('manualMatch.lookupModalTitle')"
    :description="t('manualMatch.lookupModalSubtitle')"
    :prefill-hints="lookupHints"
    :busy="busy"
    @close="lookupOpen = false"
    @select-option="handleLookupSelect"
  />
</template>
