<!-- src/client/components/modals/QuickCheckModal.vue -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import {
  AlertCircle,
  BookOpenCheck,
  CheckCircle2,
  ExternalLink,
  Layers,
  PlusCircle,
  ScanBarcode,
  Star
} from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import CameraBarcodeModal from './CameraBarcodeModal.vue';
import UnknownIsbnModal from './UnknownIsbnModal.vue';
import { useLibraryStore } from '../../stores/library.store';
import { useScanStore } from '../../stores/scan.store';
import { useUiStore } from '../../stores/ui.store';
import { formatIncludedVolumeNumbers } from '../../../shared/bibliographic/integral.util';
import type { BookView, OwnershipStatus } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const props = defineProps<{
  open: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const router = useRouter();
const libraryStore = useLibraryStore();
const scanStore = useScanStore();
const uiStore = useUiStore();

const cameraOpen = ref(false);
const resultOpen = ref(false);
const unknownIsbnOpen = ref(false);
const isResolving = ref(false);
const isSavingStatus = ref(false);
const scannedIsbn = ref('');
const resolvedBook = ref<BookView | null>(null);
const resolveError = ref(false);

const statusKind = computed<
  'lent' | 'owned' | 'covered' | 'related_warning' | 'wish' | 'none' | 'not_found'
>(() => {
  const book = resolvedBook.value;
  if (!book) return 'not_found';
  if (book.activeLoan) return 'lent';
  if (book.ownershipStatus === 'owned') return 'owned';
  if (book.ownedViaIntegral) return 'covered';
  if (book.relatedOwnership?.kind === 'integral_volumes_owned' && book.relatedOwnership.isFullyCovered) {
    return 'covered';
  }
  if (book.relatedOwnership) return 'related_warning';
  if (book.ownershipStatus === 'wish') return 'wish';
  return 'none';
});

const statusBannerClass = computed(() => {
  switch (statusKind.value) {
    case 'owned':
    case 'covered':
      return 'ds-banner--success';
    case 'lent':
    case 'wish':
    case 'related_warning':
      return 'ds-banner--warning';
    case 'not_found':
      return 'ds-banner--danger';
    default:
      return 'ds-banner--info';
  }
});

const statusMessage = computed(() => {
  const book = resolvedBook.value;
  if (!book) return t('dashboard.quickCheckNotFound', { isbn: scannedIsbn.value });
  if (book.activeLoan) {
    return t('dashboard.quickCheckOwnedLent', { name: book.activeLoan.borrowerName });
  }
  if (book.ownershipStatus === 'owned') return t('dashboard.quickCheckOwned');
  if (book.ownedViaIntegral) {
    return t('dashboard.quickCheckCovered', { title: book.ownedViaIntegral.title });
  }
  const rel = book.relatedOwnership;
  if (rel) {
    if (rel.kind === 'integral_volumes_owned') {
      const includedLabel =
        formatIncludedVolumeNumbers(rel.includedVolumes ?? book.includedVolumes ?? []) ||
        (rel.includedVolumes ?? book.includedVolumes ?? []).join(', ');
      const ownedLabel = formatIncludedVolumeNumbers(rel.ownedVolumes ?? []) || (rel.ownedVolumes ?? []).join(', ');
      const missingLabel =
        formatIncludedVolumeNumbers(rel.missingVolumes ?? []) || (rel.missingVolumes ?? []).join(', ');
      if (rel.isFullyCovered) {
        return t('dashboard.quickCheckIntegralAllOwned', { included: includedLabel || ownedLabel });
      }
      return t('dashboard.quickCheckIntegralPartialOwned', {
        included: includedLabel || ownedLabel,
        owned: ownedLabel,
        missing: missingLabel || '?'
      });
    }
    if (rel.kind === 'same_volume_other_edition') {
      return t('dashboard.quickCheckSameVolumeOtherEdition', {
        volume: rel.matchedVolumeLabel || '?',
        title: rel.matchedBookTitle || ''
      });
    }
    if (rel.kind === 'other_edition_in_franchise') {
      return t('dashboard.quickCheckOtherFranchiseCut', {
        series: rel.relatedSeriesName || book.seriesName || '',
        count: rel.ownedCountInRelatedSeries ?? 0
      });
    }
  }
  if (book.ownershipStatus === 'wish') return t('dashboard.quickCheckWished');
  if (book.isIntegral && book.includedVolumes.length > 0) {
    const includedLabel = formatIncludedVolumeNumbers(book.includedVolumes) || book.includedVolumes.join(', ');
    return t('dashboard.quickCheckIntegralNoneOwned', { included: includedLabel });
  }
  return t('dashboard.quickCheckNotOwned');
});

const relatedNavigationTarget = computed<{ path: string; label: string } | null>(() => {
  const rel = resolvedBook.value?.relatedOwnership;
  if (!rel) return null;
  if (rel.kind === 'same_volume_other_edition' && rel.matchedBookId) {
    return {
      path: `/book/${encodeURIComponent(rel.matchedBookId)}`,
      label: t('book.openOwnedMatchBtn')
    };
  }
  if (rel.kind === 'other_edition_in_franchise' && rel.relatedSeriesId) {
    return {
      path: `/series/${encodeURIComponent(rel.relatedSeriesId)}`,
      label: t('book.openRelatedSeriesBtn')
    };
  }
  return null;
});

function openRelatedTarget(): void {
  const target = relatedNavigationTarget.value;
  if (!target) return;
  emit('close');
  void router.push(target.path);
}

function resetState(): void {
  cameraOpen.value = false;
  resultOpen.value = false;
  unknownIsbnOpen.value = false;
  isResolving.value = false;
  isSavingStatus.value = false;
  scannedIsbn.value = '';
  resolvedBook.value = null;
  resolveError.value = false;
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      resetState();
      cameraOpen.value = true;
    } else {
      resetState();
    }
  },
  { immediate: true }
);

function handleCameraClose(): void {
  cameraOpen.value = false;
  if (!resultOpen.value) {
    emit('close');
  }
}

function handleResultClose(): void {
  resultOpen.value = false;
  emit('close');
}

function scanAnother(): void {
  resultOpen.value = false;
  resolvedBook.value = null;
  resolveError.value = false;
  scannedIsbn.value = '';
  cameraOpen.value = true;
}

async function handleScannedIsbn(isbn13: string): Promise<void> {
  scannedIsbn.value = isbn13;
  resolvedBook.value = null;
  resolveError.value = false;
  resultOpen.value = true;
  cameraOpen.value = false;

  // 1. Recherche instantanée dans le miroir local (fonctionne aussi hors-ligne en librairie)
  const localHit =
    libraryStore.books.find(
      (b) => b.primaryIsbn13 === isbn13 || b.knownIsbns.includes(isbn13)
    ) ?? null;

  if (
    localHit &&
    (localHit.ownershipStatus === 'owned' || Boolean(localHit.ownedViaIntegral) || uiStore.isOffline)
  ) {
    resolvedBook.value = localHit;
    scanStore.recordRecentSearchHistory({
      source: 'quick_check',
      action: 'consulted',
      title: localHit.title,
      count: 1,
      bookId: localHit.id,
      isbn13: localHit.primaryIsbn13 ?? isbn13,
      coverUrl: localHit.coverUrl ?? null
    });
    if (!uiStore.isOffline) {
      void libraryStore.logQuickCheckLocalHit({
        isbn13,
        bookId: localHit.id,
        title: localHit.title,
        ownershipStatus: localHit.ownershipStatus,
        coveredByIntegral: Boolean(localHit.ownedViaIntegral),
        source: 'local_mirror'
      });
    }
    return;
  }

  // 2. Interrogation serveur (mode preview, sans modifier la bibliothèque)
  isResolving.value = true;
  try {
    const preview = await libraryStore.resolveIsbnPreview(isbn13, 'quick_check');
    if (preview) {
      // Vérifie aussi par identifiant d'œuvre au cas où l'utilisateur possède déjà une autre édition
      const byId = libraryStore.books.find((b) => b.id === preview.id) ?? null;
      const effectiveBook = byId
        ? {
            ...byId,
            ownedViaIntegral: byId.ownedViaIntegral ?? preview.ownedViaIntegral,
            relatedOwnership: preview.relatedOwnership ?? byId.relatedOwnership ?? null
          }
        : preview;
      resolvedBook.value = effectiveBook;
      scanStore.recordRecentSearchHistory({
        source: 'quick_check',
        action: 'consulted',
        title: effectiveBook.title,
        count: 1,
        bookId: effectiveBook.id,
        isbn13: effectiveBook.primaryIsbn13 ?? isbn13,
        coverUrl: effectiveBook.coverUrl ?? null
      });
    } else {
      resolvedBook.value = null;
      resolveError.value = true;
      resultOpen.value = false;
      scanStore.recordRecentSearchHistory({
        source: 'quick_check',
        action: 'not_found',
        title: isbn13,
        count: 1,
        bookId: null,
        isbn13,
        coverUrl: null
      });
      unknownIsbnOpen.value = true;
    }
  } catch {
    resolvedBook.value = null;
    resolveError.value = true;
    resultOpen.value = false;
    scanStore.recordRecentSearchHistory({
      source: 'quick_check',
      action: 'not_found',
      title: isbn13,
      count: 1,
      bookId: null,
      isbn13,
      coverUrl: null
    });
    unknownIsbnOpen.value = true;
  } finally {
    isResolving.value = false;
  }
}

async function quickAdd(status: OwnershipStatus): Promise<void> {
  const book = resolvedBook.value;
  if (!book || isSavingStatus.value) return;
  isSavingStatus.value = true;
  try {
    await libraryStore.applyBatchStatus({ bookIds: [book.id], status });
    const updated = libraryStore.books.find((b) => b.id === book.id);
    resolvedBook.value = updated ?? { ...book, ownershipStatus: status };
    if (status === 'owned' || status === 'wish') {
      scanStore.recordRecentSearchHistory({
        source: 'quick_check',
        action: status,
        title: resolvedBook.value.title,
        count: 1,
        bookId: resolvedBook.value.id,
        isbn13: resolvedBook.value.primaryIsbn13 ?? (scannedIsbn.value || null),
        coverUrl: resolvedBook.value.coverUrl ?? null
      });
    }
    uiStore.pushToast(
      status === 'owned' ? t('dashboard.quickCheckAddOwned') : t('dashboard.quickCheckAddWish'),
      'success'
    );
  } catch (err) {
    uiStore.pushToast(err instanceof Error ? err.message : t('app.retry'), 'danger');
  } finally {
    isSavingStatus.value = false;
  }
}

function openBookDetail(): void {
  const book = resolvedBook.value;
  if (!book) return;
  emit('close');
  void router.push(`/book/${encodeURIComponent(book.id)}`);
}

function openManualCreate(): void {
  resultOpen.value = false;
  unknownIsbnOpen.value = true;
}

function handleUnknownIsbnClose(): void {
  unknownIsbnOpen.value = false;
  if (!resultOpen.value) {
    emit('close');
  }
}

function handleUnknownIsbnCreated(book: BookView): void {
  unknownIsbnOpen.value = false;
  resolvedBook.value = book;
  resolveError.value = false;
  resultOpen.value = true;
  scanStore.recordRecentSearchHistory({
    source: 'quick_check',
    action: book.ownershipStatus === 'owned' || book.ownershipStatus === 'wish' ? book.ownershipStatus : 'consulted',
    title: book.title,
    count: 1,
    bookId: book.id,
    isbn13: book.primaryIsbn13 ?? (scannedIsbn.value || null),
    coverUrl: book.coverUrl ?? null
  });
  uiStore.pushToast(
    t('scan.unknownIsbnCreatedToast', { title: book.title, isbn: book.primaryIsbn13 || scannedIsbn.value }),
    'success'
  );
}
</script>

<template>
  <CameraBarcodeModal
    :open="cameraOpen"
    mode="simple"
    :title="t('dashboard.quickCheckModalTitle')"
    @detected="handleScannedIsbn"
    @close="handleCameraClose"
  />

  <BaseModal
    :open="resultOpen"
    :title="t('dashboard.quickCheckModalTitle')"
    max-width="480px"
    @close="handleResultClose"
  >
    <div v-if="isResolving" class="quick-check-loading ds-stack--sm">
      <p class="ds-text-muted">{{ t('dashboard.quickCheckScanning') }}</p>
      <span class="ds-badge">{{ scannedIsbn }}</span>
    </div>

    <div v-else class="ds-stack">
      <div class="ds-banner quick-check-banner" :class="statusBannerClass" role="status">
        <CheckCircle2 v-if="statusKind === 'owned'" :size="20" aria-hidden="true" />
        <Layers v-else-if="statusKind === 'covered'" :size="20" aria-hidden="true" />
        <BookOpenCheck v-else-if="statusKind === 'lent'" :size="20" aria-hidden="true" />
        <Star v-else-if="statusKind === 'wish'" :size="20" aria-hidden="true" />
        <AlertCircle v-else :size="20" aria-hidden="true" />
        <strong>{{ statusMessage }}</strong>
      </div>

      <div v-if="resolvedBook" class="quick-check-book">
        <div class="quick-check-book__cover">
          <img
            v-if="resolvedBook.coverUrl"
            :src="resolvedBook.coverUrl"
            :alt="resolvedBook.title"
          />
          <span v-else class="quick-check-book__placeholder">
            {{ resolvedBook.title.slice(0, 2).toUpperCase() }}
          </span>
        </div>
        <div class="quick-check-book__meta ds-stack--xs">
          <strong>{{ resolvedBook.title }}</strong>
          <p v-if="resolvedBook.seriesName" class="ds-text-muted">
            {{ resolvedBook.seriesName }}
            <template v-if="resolvedBook.volumeLabel"> — {{ resolvedBook.volumeLabel }}</template>
            <template v-else-if="resolvedBook.volumeNumber !== null">
              — T.{{ resolvedBook.volumeNumber }}
            </template>
          </p>
          <p class="ds-text-muted">
            {{ resolvedBook.authors.join(', ') || t('app.unknownAuthor') }}
          </p>
          <p v-if="resolvedBook.publisher || resolvedBook.publishYear" class="ds-text-muted quick-check-book__pub">
            {{ [resolvedBook.publisher, resolvedBook.publishYear].filter(Boolean).join(' · ') }}
          </p>
        </div>
      </div>

      <!-- Actions rapides si l'ouvrage existe mais n'est pas encore possédé -->
      <div
        v-if="resolvedBook && (statusKind === 'none' || statusKind === 'related_warning')"
        class="quick-check-actions"
      >
        <button
          v-if="relatedNavigationTarget"
          type="button"
          class="ds-btn"
          @click="openRelatedTarget"
        >
          <ExternalLink :size="16" aria-hidden="true" />
          {{ relatedNavigationTarget.label }}
        </button>
        <button
          type="button"
          class="ds-btn ds-btn--primary"
          :disabled="isSavingStatus"
          @click="quickAdd('owned')"
        >
          <PlusCircle :size="16" aria-hidden="true" />
          {{ t('dashboard.quickCheckAddOwned') }}
        </button>
        <button
          v-if="resolvedBook.ownershipStatus === 'none'"
          type="button"
          class="ds-btn"
          :disabled="isSavingStatus"
          @click="quickAdd('wish')"
        >
          <Star :size="16" aria-hidden="true" />
          {{ t('dashboard.quickCheckAddWish') }}
        </button>
      </div>

      <div v-else-if="resolvedBook && statusKind === 'wish'" class="quick-check-actions">
        <button
          type="button"
          class="ds-btn ds-btn--primary"
          :disabled="isSavingStatus"
          @click="quickAdd('owned')"
        >
          <PlusCircle :size="16" aria-hidden="true" />
          {{ t('dashboard.quickCheckAddOwned') }}
        </button>
      </div>

      <div v-else-if="!resolvedBook" class="quick-check-actions">
        <button type="button" class="ds-btn ds-btn--primary" @click="openManualCreate">
          {{ t('scan.unknownIsbnCreateBtn') }}
        </button>
      </div>
    </div>

    <template #footer>
      <button type="button" class="ds-btn ds-btn--primary" @click="scanAnother">
        <ScanBarcode :size="16" aria-hidden="true" />
        {{ t('dashboard.quickCheckScanAnother') }}
      </button>
      <button v-if="resolvedBook" type="button" class="ds-btn" @click="openBookDetail">
        <ExternalLink :size="15" aria-hidden="true" />
        {{ t('dashboard.openSheet') }}
      </button>
      <button type="button" class="ds-btn ds-btn--ghost" @click="handleResultClose">
        {{ t('app.close') }}
      </button>
    </template>
  </BaseModal>

  <UnknownIsbnModal
    :open="unknownIsbnOpen"
    :isbn="scannedIsbn"
    @close="handleUnknownIsbnClose"
    @created="handleUnknownIsbnCreated"
  />
</template>

<style scoped>
.quick-check-loading {
  align-items: center;
  text-align: center;
  padding: var(--space-4) 0;
}

.quick-check-banner {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: 0.95rem;
}

.quick-check-book {
  display: flex;
  gap: var(--space-3);
  align-items: flex-start;
  padding: var(--space-3);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
}

.quick-check-book__cover {
  flex: 0 0 72px;
  aspect-ratio: 2 / 3;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  display: flex;
  align-items: center;
  justify-content: center;
}

.quick-check-book__cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.quick-check-book__placeholder {
  font-weight: 700;
  color: var(--text-muted);
}

.quick-check-book__meta {
  min-inline-size: 0;
  flex: 1;
}

.quick-check-book__meta p {
  margin: 0;
  font-size: 0.85rem;
}

.quick-check-book__pub {
  font-size: 0.8rem;
}

.quick-check-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.quick-check-actions .ds-btn {
  flex: 1 1 160px;
}
</style>
