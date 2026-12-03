<!-- src/client/components/books/GenresPicker.vue -->
<!-- Sélecteur DRY unique de sous-genres (chips cliquables + ajout de genre libre + ajout optionnel aux défauts).
     Partagé entre BookCreateForm, BookEditView, PhotoItemModal et AdminView. -->
<script setup lang="ts">
import { computed, ref } from 'vue';
import { Plus } from '@lucide/vue';
import { isExclusiveMainCategoryLabel } from '../../../shared/bibliographic/category-classifier';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    modelValue: string[];
    availableGenres: readonly string[];
    label?: string;
    hideLabel?: boolean;
    allowCustom?: boolean;
    allowAddToDefaults?: boolean;
    addLabel?: string;
    placeholder?: string;
    embedded?: boolean;
  }>(),
  {
    label: undefined,
    hideLabel: false,
    allowCustom: true,
    allowAddToDefaults: false,
    addLabel: undefined,
    placeholder: undefined,
    embedded: false
  }
);

const emit = defineEmits<{
  (e: 'update:modelValue', next: string[]): void;
  (e: 'add-default-genre', genre: string): void;
}>();

const customInput = ref('');
const customWarning = ref('');

const allChoices = computed(() => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of [...props.availableGenres, ...props.modelValue]) {
    const clean = raw.trim();
    if (!clean || isExclusiveMainCategoryLabel(clean)) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
});

function isSelected(genre: string): boolean {
  const key = genre.toLowerCase();
  return props.modelValue.some((g) => g.toLowerCase() === key);
}

function toggleGenre(genre: string): void {
  const key = genre.toLowerCase();
  const next = isSelected(genre)
    ? props.modelValue.filter((g) => g.toLowerCase() !== key)
    : [...props.modelValue, genre];
  emit('update:modelValue', next);
}

function addCustomGenre(alsoToDefaults: boolean): void {
  const clean = customInput.value.trim();
  if (!clean) return;
  if (isExclusiveMainCategoryLabel(clean)) {
    customWarning.value = t('profile.genresExclusiveMainCatHint', { genre: clean });
    return;
  }
  customWarning.value = '';
  if (!isSelected(clean)) {
    emit('update:modelValue', [...props.modelValue, clean]);
  }
  if (alsoToDefaults) {
    emit('add-default-genre', clean);
  }
  customInput.value = '';
}
</script>

<template>
  <div :class="embedded ? 'ds-stack--sm' : 'ds-panel ds-stack'">
    <span v-if="!hideLabel" class="ds-label">{{ label || t('book.genresLabel') }}</span>

    <div class="ds-chips">
      <button
        v-for="g in allChoices"
        :key="g"
        type="button"
        class="ds-chip genres-picker__chip"
        :class="{ 'genres-picker__chip--active': isSelected(g) }"
        :aria-pressed="isSelected(g)"
        @click="toggleGenre(g)"
      >
        {{ g }}
      </button>
    </div>

    <div v-if="allowCustom" class="ds-row genres-picker__custom-row">
      <input
        v-model="customInput"
        type="text"
        class="ds-input genres-picker__input"
        :placeholder="placeholder || t('batch.genresCustomPlaceholder')"
        @input="customWarning = ''"
        @keydown.enter.prevent="addCustomGenre(false)"
      />
      <button
        type="button"
        class="ds-btn ds-btn--sm"
        :disabled="!customInput.trim()"
        @click="addCustomGenre(false)"
      >
        <Plus v-if="!allowAddToDefaults && !addLabel" :size="14" aria-hidden="true" />
        <span>{{ addLabel || (allowAddToDefaults ? t('book.addGenreToBook') : t('profile.genresAddBtn')) }}</span>
      </button>
      <button
        v-if="allowAddToDefaults"
        type="button"
        class="ds-btn ds-btn--sm"
        :disabled="!customInput.trim()"
        @click="addCustomGenre(true)"
      >
        {{ t('book.addGenreToDefaults') }}
      </button>
    </div>

    <p v-if="customWarning" class="genres-picker__warning" role="alert">
      {{ customWarning }}
    </p>

    <slot name="footer" />
  </div>
</template>

<style scoped>
.genres-picker__chip {
  cursor: pointer;
}

.genres-picker__chip--active {
  background: var(--accent-soft);
  border-color: var(--accent-border);
  color: var(--accent);
}

.genres-picker__custom-row {
  flex-wrap: wrap;
}

.genres-picker__input {
  flex: 1;
  min-width: 170px;
}

.genres-picker__warning {
  margin: 0;
  font-size: 0.82rem;
  color: var(--danger);
}
</style>
