<!-- src/client/components/modals/BatchGenreModal.vue -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import BaseModal from '../base/BaseModal.vue';
import GenresPicker from '../books/GenresPicker.vue';
import { BOOK_MAIN_CATEGORIES, type BookMainCategory } from '../../../shared/types/domain.types';
import type { BatchGenresMode } from '../../../shared/schemas/library.schema';
import { t } from '../../../shared/locales';

export interface BatchGenresSubmitPayload {
  mainCategory?: BookMainCategory;
  genres?: string[];
  genresMode: BatchGenresMode;
}

const props = defineProps<{
  open: boolean;
  bookCount: number;
  titleOverride?: string;
  defaultGenres: string[];
  busy?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'confirm', payload: BatchGenresSubmitPayload): void;
  (e: 'add-default-genre', genre: string): void;
}>();

const selectedMainCategory = ref<BookMainCategory | ''>('');
const selectedGenres = ref<string[]>([]);
const genresMode = ref<BatchGenresMode>('add');

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      selectedMainCategory.value = '';
      selectedGenres.value = [];
      genresMode.value = 'add';
    }
  }
);

const canSubmit = computed(
  () =>
    selectedMainCategory.value !== '' ||
    selectedGenres.value.length > 0 ||
    genresMode.value === 'replace'
);

function removeGenre(genre: string): void {
  const key = genre.toLowerCase();
  selectedGenres.value = selectedGenres.value.filter((g) => g.toLowerCase() !== key);
}

function handleConfirm(): void {
  if (!canSubmit.value) return;
  const payload: BatchGenresSubmitPayload = {
    genresMode: genresMode.value
  };
  if (selectedMainCategory.value) {
    payload.mainCategory = selectedMainCategory.value;
  }
  if (selectedGenres.value.length > 0 || genresMode.value === 'replace') {
    payload.genres = [...selectedGenres.value];
  }
  emit('confirm', payload);
}
</script>

<template>
  <BaseModal
    :open="open"
    :title="titleOverride || t('batch.genresModalTitle', { count: bookCount })"
    max-width="580px"
    @close="emit('close')"
  >
    <div class="ds-stack">
      <!-- 1. Redéfinition globale du genre principal -->
      <div class="ds-field">
        <label class="ds-label" for="batch-main-category">
          {{ t('batch.genresMainCategoryLabel') }}
        </label>
        <select id="batch-main-category" v-model="selectedMainCategory" class="ds-select">
          <option value="">{{ t('batch.genresMainCategoryKeep') }}</option>
          <option v-for="cat in BOOK_MAIN_CATEGORIES" :key="cat" :value="cat">
            {{ cat }}
          </option>
        </select>
        <p class="ds-text-muted batch-genre-hint">
          {{ t('batch.genresMainCategoryHint') }}
        </p>
      </div>

      <!-- 2. Genres secondaires / Thèmes (Ajouter / Retirer / Remplacer) -->
      <div class="ds-stack--sm batch-genre-section">
        <span class="ds-label">{{ t('batch.genresSecondaryLabel') }}</span>

        <div class="ds-segmented" role="radiogroup" :aria-label="t('batch.genresSecondaryLabel')">
          <button
            type="button"
            role="radio"
            class="ds-segmented__btn"
            :class="{ 'ds-segmented__btn--active': genresMode === 'add' }"
            :aria-checked="genresMode === 'add'"
            @click="genresMode = 'add'"
          >
            {{ t('batch.genresModeAdd') }}
          </button>
          <button
            type="button"
            role="radio"
            class="ds-segmented__btn"
            :class="{ 'ds-segmented__btn--active': genresMode === 'remove' }"
            :aria-checked="genresMode === 'remove'"
            @click="genresMode = 'remove'"
          >
            {{ t('batch.genresModeRemove') }}
          </button>
          <button
            type="button"
            role="radio"
            class="ds-segmented__btn"
            :class="{ 'ds-segmented__btn--active': genresMode === 'replace' }"
            :aria-checked="genresMode === 'replace'"
            @click="genresMode = 'replace'"
          >
            {{ t('batch.genresModeReplace') }}
          </button>
        </div>

        <p v-if="genresMode === 'replace'" class="ds-text-muted batch-genre-hint">
          {{ t('batch.genresModeReplaceHint') }}
        </p>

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
                <button
                  type="button"
                  class="ds-chip__remove"
                  :aria-label="t('app.delete')"
                  @click="removeGenre(genre)"
                >
                  ×
                </button>
              </span>
            </div>
          </template>
        </GenresPicker>
      </div>
    </div>

    <template #footer>
      <button type="button" class="ds-btn" :disabled="busy" @click="emit('close')">
        {{ t('app.cancel') }}
      </button>
      <button
        type="button"
        class="ds-btn ds-btn--primary"
        :disabled="busy || !canSubmit"
        @click="handleConfirm"
      >
        {{ busy ? t('app.loading') : t('batch.genresApplyBtn') }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.batch-genre-hint {
  margin: 0;
  font-size: 0.82rem;
}

.batch-genre-section {
  border-top: 1px solid var(--border-subtle);
  padding-top: var(--space-3);
}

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
