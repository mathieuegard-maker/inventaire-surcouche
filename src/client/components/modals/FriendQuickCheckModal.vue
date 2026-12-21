<!-- src/client/components/modals/FriendQuickCheckModal.vue -->
<!-- Vérification rapide par scan code-barres ISBN-13 face à la bibliothèque d'un ami (cadeaux sans doublon). -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  AlertTriangle,
  CheckCircle2,
  Gift,
  HelpCircle,
  ScanBarcode,
  Sparkles
} from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import CameraBarcodeModal from './CameraBarcodeModal.vue';
import {
  useSocialStore,
  type GiftReservationStatus,
  type SharedIsbnCheckData
} from '../../stores/social.store';
import { useUiStore } from '../../stores/ui.store';
import { getErrorMessage } from '../../utils/error.util';
import { formatIncludedVolumeNumbers } from '../../../shared/bibliographic/integral.util';
import { t } from '../../../shared/locales';

const props = defineProps<{
  open: boolean;
  token: string;
  friendName: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'updated-reservation', payload: { bookId: string; status: GiftReservationStatus }): void;
}>();

const socialStore = useSocialStore();
const uiStore = useUiStore();

const cameraOpen = ref(false);
const resultOpen = ref(false);
const loading = ref(false);
const busyReserve = ref(false);
const scannedIsbn = ref('');
const errorMsg = ref('');
const result = ref<SharedIsbnCheckData | null>(null);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      result.value = null;
      errorMsg.value = '';
      scannedIsbn.value = '';
      resultOpen.value = false;
      cameraOpen.value = true;
    } else {
      cameraOpen.value = false;
      resultOpen.value = false;
    }
  }
);

const displayName = computed(() => result.value?.ownerUsername || props.friendName || '');

const verdictKind = computed<'owned' | 'covered' | 'warning' | 'wish' | 'none' | 'not_found'>(() => {
  const b = result.value?.book;
  if (!b) return 'not_found';
  if (b.ownershipStatus === 'owned') return 'owned';
  if (b.ownedViaIntegral) return 'covered';
  if (b.relatedOwnership?.kind === 'integral_volumes_owned' && b.relatedOwnership.isFullyCovered) {
    return 'covered';
  }
  if (b.relatedOwnership) return 'warning';
  if (b.ownershipStatus === 'wish') {
    if (b.giftReservation === 'reserved_by_other') return 'warning';
    return 'wish';
  }
  return 'none';
});

const bannerClass = computed(() => {
  switch (verdictKind.value) {
    case 'owned':
    case 'covered':
      return 'ds-banner--success';
    case 'wish':
      return 'ds-banner--info';
    case 'warning':
      return 'ds-banner--warning';
    case 'not_found':
      return 'ds-banner--danger';
    default:
      return 'ds-banner--info';
  }
});

const verdictMessage = computed(() => {
  const name = displayName.value;
  const b = result.value?.book;
  if (!b) return t('social.scanCheckNotFound', { isbn: scannedIsbn.value });
  if (b.ownershipStatus === 'owned') {
    return b.isLent
      ? t('social.scanCheckOwnedLent', { name })
      : t('social.scanCheckOwned', { name });
  }
  if (b.ownedViaIntegral) {
    return t('social.scanCheckCovered', { name, title: b.ownedViaIntegral.title });
  }
  const rel = b.relatedOwnership;
  if (rel) {
    if (rel.kind === 'integral_volumes_owned') {
      const includedLabel =
        formatIncludedVolumeNumbers(rel.includedVolumes ?? b.includedVolumes ?? []) ||
        (rel.includedVolumes ?? b.includedVolumes ?? []).join(', ');
      const ownedLabel = formatIncludedVolumeNumbers(rel.ownedVolumes ?? []) || (rel.ownedVolumes ?? []).join(', ');
      const missingLabel = formatIncludedVolumeNumbers(rel.missingVolumes ?? []) || (rel.missingVolumes ?? []).join(', ');
      return rel.isFullyCovered
        ? t('social.scanCheckIntegralAllOwned', { name, included: includedLabel || ownedLabel })
        : t('social.scanCheckIntegralPartialOwned', {
            name,
            owned: ownedLabel,
            missing: missingLabel || '?'
          });
    }
    if (rel.kind === 'same_volume_other_edition') {
      return t('social.scanCheckSameVolumeOtherEdition', {
        name,
        volume: rel.matchedVolumeLabel || '?',
        title: rel.matchedBookTitle || ''
      });
    }
    return t('social.scanCheckOtherCut', {
      name,
      count: rel.ownedCountInRelatedSeries ?? 0,
      series: rel.relatedSeriesName || b.seriesName || ''
    });
  }
  if (b.ownershipStatus === 'wish') {
    if (b.giftReservation === 'reserved_by_other') return t('social.giftReservedByOther');
    if (b.giftReservation === 'reserved_by_me') return t('social.giftReservedByMe');
    return t('social.scanCheckWish', { name });
  }
  return t('social.scanCheckNotOwned', { name });
});

async function handleDetected(isbn13: string): Promise<void> {
  cameraOpen.value = false;
  scannedIsbn.value = isbn13;
  errorMsg.value = '';
  result.value = null;
  loading.value = true;
  resultOpen.value = true;
  try {
    result.value = await socialStore.checkIsbnForFriend(props.token, isbn13);
  } catch (err) {
    errorMsg.value = getErrorMessage(err);
  } finally {
    loading.value = false;
  }
}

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
  result.value = null;
  errorMsg.value = '';
  cameraOpen.value = true;
}

async function handleReserve(): Promise<void> {
  const b = result.value?.book;
  if (!b || !result.value) return;
  busyReserve.value = true;
  try {
    const status = await socialStore.reserveGift(props.token, b.id);
    result.value = {
      ...result.value,
      book: { ...b, giftReservation: status }
    };
    emit('updated-reservation', { bookId: b.id, status });
    uiStore.pushToast(t('social.giftReservedToast'), 'success');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    busyReserve.value = false;
  }
}

async function handleCancelReserve(): Promise<void> {
  const b = result.value?.book;
  if (!b || !result.value) return;
  busyReserve.value = true;
  try {
    const status = await socialStore.cancelGiftReservation(props.token, b.id);
    result.value = {
      ...result.value,
      book: { ...b, giftReservation: status }
    };
    emit('updated-reservation', { bookId: b.id, status });
    uiStore.pushToast(t('social.giftCanceledToast'), 'info');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    busyReserve.value = false;
  }
}
</script>

<template>
  <div>
    <CameraBarcodeModal
      :open="cameraOpen"
      mode="simple"
      :title="t('social.scanCheckTitle', { name: friendName })"
      @close="handleCameraClose"
      @detected="handleDetected"
    />

    <BaseModal
      :open="resultOpen"
      :title="t('social.scanCheckTitle', { name: displayName })"
      max-width="460px"
      @close="handleResultClose"
    >
      <div class="ds-stack">
        <p v-if="loading" class="ds-text-muted">{{ t('social.scanCheckLoading') }}</p>

        <div v-else-if="errorMsg" class="ds-banner ds-banner--danger" role="alert">
          {{ errorMsg }}
        </div>

        <template v-else-if="result">
          <div class="ds-banner friend-check-banner" :class="bannerClass" role="status">
            <CheckCircle2 v-if="verdictKind === 'owned' || verdictKind === 'covered'" :size="18" aria-hidden="true" />
            <AlertTriangle v-else-if="verdictKind === 'warning' || verdictKind === 'not_found'" :size="18" aria-hidden="true" />
            <Gift v-else-if="verdictKind === 'wish'" :size="18" aria-hidden="true" />
            <Sparkles v-else-if="verdictKind === 'none'" :size="18" aria-hidden="true" />
            <HelpCircle v-else :size="18" aria-hidden="true" />
            <span>{{ verdictMessage }}</span>
          </div>

          <article v-if="result.book" class="friend-check-book">
            <img
              v-if="result.book.coverUrl"
              :src="result.book.coverUrl"
              :alt="result.book.title"
              class="friend-check-book__cover"
            />
            <div class="friend-check-book__meta ds-stack--sm">
              <strong>{{ result.book.title }}</strong>
              <span v-if="result.book.seriesName" class="ds-text-muted">
                {{ result.book.seriesName }}
                <template v-if="result.book.volumeLabel"> · T.{{ result.book.volumeLabel }}</template>
              </span>
              <span v-if="result.book.authors.length > 0" class="ds-text-muted">
                {{ result.book.authors.join(', ') }}
              </span>
            </div>
          </article>

          <div
            v-if="result.book && result.book.ownershipStatus === 'wish' && result.canReserveGifts"
            class="ds-row"
          >
            <button
              v-if="result.book.giftReservation === 'available'"
              type="button"
              class="ds-btn ds-btn--primary"
              :disabled="busyReserve"
              @click="handleReserve"
            >
              <Gift :size="15" aria-hidden="true" />
              <span>{{ t('social.giftReserveBtn') }}</span>
            </button>
            <button
              v-else-if="result.book.giftReservation === 'reserved_by_me'"
              type="button"
              class="ds-btn"
              :disabled="busyReserve"
              @click="handleCancelReserve"
            >
              <span>{{ t('social.giftCancelReserveBtn') }}</span>
            </button>
          </div>
        </template>
      </div>

      <template #footer>
        <button type="button" class="ds-btn" @click="handleResultClose">
          {{ t('app.close') }}
        </button>
        <button type="button" class="ds-btn ds-btn--primary" @click="scanAnother">
          <ScanBarcode :size="15" aria-hidden="true" />
          <span>{{ t('social.scanCheckScanAnother') }}</span>
        </button>
      </template>
    </BaseModal>
  </div>
</template>

<style scoped>
.friend-check-banner {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.friend-check-book {
  display: flex;
  gap: var(--space-3);
  align-items: flex-start;
  padding: var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
}

.friend-check-book__cover {
  width: 64px;
  height: 92px;
  object-fit: cover;
  border-radius: var(--radius-sm);
  flex-shrink: 0;
}

.friend-check-book__meta {
  min-width: 0;
}
</style>
