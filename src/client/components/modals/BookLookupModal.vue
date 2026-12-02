<!-- src/client/components/modals/BookLookupModal.vue -->
<!-- Modale réutilisable (DRY) enveloppant BookLookupPanel :
     partagée entre PhotoItemModal, BookEditView, ImportReportPanel et SeriesDetailView (« + Ajouter un tome »). -->
<script setup lang="ts">
import { ref, watch } from 'vue';
import BaseModal from '../base/BaseModal.vue';
import BookLookupPanel, { type BookLookupHints } from '../books/BookLookupPanel.vue';
import type { PhotoCandidateOption } from '../../stores/scan.store';
import { t } from '../../../shared/locales';

export type { BookLookupHints };

const props = withDefaults(
  defineProps<{
    open: boolean;
    mode: 'retry' | 'pick';
    title?: string;
    description?: string;
    busy?: boolean;
    initialHints?: BookLookupHints;
    prefillHints?: BookLookupHints;
    prefillLabel?: string;
    allowManualCreate?: boolean;
    selectLabel?: string;
  }>(),
  {
    title: undefined,
    description: undefined,
    busy: false,
    initialHints: undefined,
    prefillHints: undefined,
    prefillLabel: undefined,
    allowManualCreate: false,
    selectLabel: undefined
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'submit-hints', hints: BookLookupHints): void;
  (e: 'select-option', option: PhotoCandidateOption): void;
  (e: 'create-manual', hints: BookLookupHints): void;
}>();

const panelRef = ref<InstanceType<typeof BookLookupPanel> | null>(null);
const searching = ref(false);

watch(
  () => props.open,
  (isOpen) => {
    // Réinitialise systématiquement `searching` à la fermeture ou réouverture :
    // évite un blocage définitif sur « Chargement… » si l'utilisateur ferme la modale pendant une requête lente.
    searching.value = false;
    if (isOpen) {
      panelRef.value?.reset(props.initialHints);
    }
  }
);
</script>

<template>
  <BaseModal
    :open="open"
    :title="title || t('scan.manualSearchTitle')"
    max-width="600px"
    @close="emit('close')"
  >
    <BookLookupPanel
      v-if="open"
      ref="panelRef"
      :mode="mode"
      :description="description"
      :busy="busy"
      :initial-hints="initialHints"
      :prefill-hints="prefillHints"
      :prefill-label="prefillLabel"
      :allow-manual-create="allowManualCreate"
      :select-label="selectLabel"
      form-id="book-lookup-modal-form"
      id-prefix="lookup-modal"
      :show-inline-actions="false"
      @update:searching="(v) => (searching = v)"
      @submit-hints="(h) => emit('submit-hints', h)"
      @select-option="(o) => emit('select-option', o)"
      @create-manual="(h) => emit('create-manual', h)"
    />

    <template #footer>
      <button type="button" class="ds-btn" :disabled="searching || busy" @click="emit('close')">
        {{ t('app.cancel') }}
      </button>
      <button
        type="submit"
        form="book-lookup-modal-form"
        class="ds-btn ds-btn--primary"
        :disabled="searching || busy"
      >
        {{ searching || busy ? t('app.loading') : t('scan.launchBnfSearch') }}
      </button>
    </template>
  </BaseModal>
</template>
