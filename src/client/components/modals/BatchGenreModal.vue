<!-- src/client/components/modals/BatchGenreModal.vue -->
<script setup lang="ts">
import { ref, watch } from 'vue';
import BaseModal from '../base/BaseModal.vue';
import GenresPicker from '../books/GenresPicker.vue';
import { t } from '../../../shared/locales';

const props = defineProps<{
  open: boolean;
  bookCount: number;
  defaultGenres: string[];
  busy?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'confirm', genres: string[]): void;
  (e: 'add-default-genre', genre: string): void;
}>();

const selectedGenres = ref<string[]>([]);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      selectedGenres.value = [];
    }
  }
);

function removeGenre(genre: string): void {
  const key = genre.toLowerCase();
  selectedGenres.value = selectedGenres.value.filter((g) => g.toLowerCase() !== key);
}

function handleConfirm(): void {
  if (selectedGenres.value.length === 0) return;
  emit('confirm', [...selectedGenres.value]);
}
</script>

<template>
  <BaseModal
    :open="open"
    :title="t('batch.genresModalTitle', { count: bookCount })"
    max-width="560px"
    @close="emit('close')"
  >
    <GenresPicker
      v-model="selectedGenres"
      :available-genres="defaultGenres"
      hide-label
      embedded
      allow-add-to-defaults
      :add-label="t('batch.genresAddToBatch')"
      @add-default-genre="(g) => emit('add-default-genre', g)"
    >
      <template #footer>
        <div v-if="selectedGenres.length > 0" class="ds-chips batch-genre-selected">
          <span v-for="genre in selectedGenres" :key="genre" class="ds-chip batch-genre-chip--active">
            <span>{{ genre }}</span>
            <button type="button" class="ds-chip__remove" :aria-label="t('app.delete')" @click="removeGenre(genre)">
              ×
            </button>
          </span>
        </div>
      </template>
    </GenresPicker>

    <template #footer>
      <button type="button" class="ds-btn" :disabled="busy" @click="emit('close')">
        {{ t('app.cancel') }}
      </button>
      <button
        type="button"
        class="ds-btn ds-btn--primary"
        :disabled="busy || selectedGenres.length === 0"
        @click="handleConfirm"
      >
        {{ busy ? t('app.loading') : t('batch.genresApplyBtn', { count: selectedGenres.length }) }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.batch-genre-selected {
  padding-top: var(--space-1);
}

.batch-genre-chip--active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}
</style>
