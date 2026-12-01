<!-- src/client/components/modals/CancelJobModal.vue -->
<!-- Modale unique (DRY) d'annulation avec choix utilisateur, partagée entre l'Import de collection
     et la Photo IA (analyse OCR & ajout lot) : conserver les N déjà traités vs ne rien conserver. -->
<script setup lang="ts">
import { computed } from 'vue';
import BaseModal from '../base/BaseModal.vue';
import type { JobCancelMode } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    open: boolean;
    kind: 'import' | 'photo_ocr' | 'photo_commit';
    processedCount: number;
    totalCount: number;
    busy?: boolean;
  }>(),
  {
    busy: false
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'confirm', mode: JobCancelMode): void;
}>();

const safeDone = computed(() => Math.max(0, Math.floor(props.processedCount || 0)));
const safeTotal = computed(() => Math.max(safeDone.value, Math.floor(props.totalCount || 0)));

const descriptionText = computed(() => {
  if (props.kind === 'photo_ocr') {
    return t('scan.cancelJobDescPhotoOcr', { done: safeDone.value, total: safeTotal.value });
  }
  if (props.kind === 'photo_commit') {
    return t('scan.cancelJobDescPhotoCommit', { done: safeDone.value, total: safeTotal.value });
  }
  return t('scan.cancelJobDescImport', { done: safeDone.value, total: safeTotal.value });
});

const keepProcessedLabel = computed(() => {
  if (props.kind === 'photo_ocr') {
    return t('scan.cancelJobKeepProcessedPhotoOcr', { count: safeDone.value });
  }
  if (props.kind === 'photo_commit') {
    return t('scan.cancelJobKeepProcessedPhotoCommit', { count: safeDone.value });
  }
  return t('scan.cancelJobKeepProcessedImport', { count: safeDone.value });
});
</script>

<template>
  <BaseModal
    :open="open"
    :title="t('scan.cancelJobModalTitle')"
    max-width="500px"
    @close="emit('close')"
  >
    <div class="ds-stack">
      <p class="cancel-job__desc">{{ descriptionText }}</p>

      <div class="ds-stack cancel-job__actions">
        <button
          v-if="safeDone > 0"
          type="button"
          class="ds-btn ds-btn--primary"
          :disabled="busy"
          @click="emit('confirm', 'keep_processed')"
        >
          {{ busy ? t('app.loading') : keepProcessedLabel }}
        </button>

        <button
          type="button"
          class="ds-btn ds-btn--danger"
          :disabled="busy"
          @click="emit('confirm', 'discard')"
        >
          {{ busy ? t('app.loading') : t('scan.cancelJobDiscardBtn') }}
        </button>
      </div>
    </div>

    <template #footer>
      <button type="button" class="ds-btn" autofocus :disabled="busy" @click="emit('close')">
        {{ t('scan.cancelJobContinueBtn') }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.cancel-job__desc {
  margin: 0;
  color: var(--text-primary);
}

.cancel-job__actions {
  gap: var(--space-2);
}

.cancel-job__actions .ds-btn {
  width: 100%;
  justify-content: center;
}
</style>
