<!-- src/client/components/modals/BatchShelfModal.vue -->
<!-- Modale d'attribution d'étagère (1 livre, sélection de livres, ou série entière). -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { RouterLink } from 'vue-router';
import BaseModal from '../base/BaseModal.vue';
import ShelfCascadeSelect from '../shelves/ShelfCascadeSelect.vue';
import { useLibraryStore } from '../../stores/library.store';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    open: boolean;
    targetMode: 'books' | 'series' | 'single-series';
    targetCount: number;
    seriesName?: string;
    initialShelfId?: string | null;
    submitting?: boolean;
  }>(),
  {
    seriesName: '',
    initialShelfId: null,
    submitting: false
  }
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'submit', shelfId: string | null): void;
}>();

const libraryStore = useLibraryStore();
const selectedShelfId = ref<string | null>(props.initialShelfId ?? null);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      selectedShelfId.value = props.initialShelfId ?? null;
      if (libraryStore.shelves.length === 0) {
        void libraryStore.refreshShelves().catch(() => {});
      }
    }
  }
);

const description = computed(() => {
  if (props.targetMode === 'single-series') {
    return t('shelves.batchDescSingleSeries', {
      name: props.seriesName,
      count: props.targetCount
    });
  }
  if (props.targetMode === 'series') {
    return t('shelves.batchDescSeries', { count: props.targetCount });
  }
  return t('shelves.batchDescBooks', { count: props.targetCount });
});

const selectedPath = computed(() => libraryStore.getShelfPath(selectedShelfId.value));
</script>

<template>
  <BaseModal :open="open" :title="t('shelves.batchTitle')" max-width="460px" @close="emit('close')">
    <div class="ds-stack">
      <p class="ds-text-muted">{{ description }}</p>

      <div v-if="libraryStore.shelves.length === 0" class="ds-banner ds-banner--warning">
        <span>{{ t('shelves.noShelvesYetHint') }}</span>
        <RouterLink to="/profile?tab=shelves" class="ds-link" @click="emit('close')">
          {{ t('shelves.manageLink') }}
        </RouterLink>
      </div>

      <template v-else>
        <ShelfCascadeSelect
          v-model="selectedShelfId"
          :shelves="libraryStore.shelves"
          :level-labels="libraryStore.shelfLevelLabels"
        />
        <p v-if="selectedPath" class="batch-shelf-preview ds-text-muted">
          {{ selectedPath }}
        </p>
        <p class="batch-shelf-hint ds-text-muted">{{ t('shelves.privateNote') }}</p>
      </template>
    </div>

    <template #footer>
      <button type="button" class="ds-btn" :disabled="submitting" @click="emit('close')">
        {{ t('shelves.cancelBtn') }}
      </button>
      <button
        type="button"
        class="ds-btn ds-btn--primary"
        :disabled="submitting || libraryStore.shelves.length === 0"
        @click="emit('submit', selectedShelfId)"
      >
        {{ t('shelves.batchApplyBtn') }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.batch-shelf-preview {
  font-size: 0.9rem;
  font-weight: 600;
  color: var(--text-primary);
}

.batch-shelf-hint {
  font-size: 0.82rem;
}
</style>
