<!-- src/client/components/modals/SeriesMergeModal.vue -->
<!-- Modale de fusion multi-séries (Couche 3 Foyer) :
     propose en cartes radio chacun des titres des séries sélectionnées (plus un titre personnalisé optionnel)
     afin que l'utilisateur choisisse précisément lequel conserver. -->
<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { BookOpen, GitMerge } from '@lucide/vue';
import BaseModal from '../base/BaseModal.vue';
import { apiRequest } from '../../api/client';
import { getErrorMessage } from '../../utils/error.util';
import { useLibraryStore } from '../../stores/library.store';
import { useUiStore } from '../../stores/ui.store';
import type { SeriesView } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const CUSTOM_CHOICE_VALUE = '__custom__';

const props = defineProps<{
  open: boolean;
  seriesList: SeriesView[];
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'merged', targetSeriesId: string): void;
}>();

const libraryStore = useLibraryStore();
const uiStore = useUiStore();

const selectedChoice = ref<string>('');
const customTitle = ref('');
const validationError = ref('');
const submitting = ref(false);
const customInputRef = ref<HTMLInputElement | null>(null);

const orderedSeries = computed<SeriesView[]>(() =>
  [...props.seriesList].sort(
    (a, b) =>
      b.ownedCount - a.ownedCount ||
      b.knownVolumesCount - a.knownVolumesCount ||
      a.canonicalName.localeCompare(b.canonicalName, 'fr', { sensitivity: 'base' })
  )
);

const isCustomChoice = computed(() => selectedChoice.value === CUSTOM_CHOICE_VALUE);

watch(
  () => [props.open, orderedSeries.value.map((s) => s.id).join(',')] as const,
  ([isOpen]) => {
    if (isOpen) {
      selectedChoice.value = orderedSeries.value[0]?.id ?? '';
      customTitle.value = '';
      validationError.value = '';
    }
  },
  { immediate: true }
);

function handleChoiceChange(value: string): void {
  selectedChoice.value = value;
  validationError.value = '';
  if (value === CUSTOM_CHOICE_VALUE) {
    void nextTick(() => customInputRef.value?.focus());
  }
}

async function handleSubmit(): Promise<void> {
  if (submitting.value || props.seriesList.length < 2) return;

  if (isCustomChoice.value && !customTitle.value.trim()) {
    validationError.value = t('series.mergeCustomTitleRequiredError');
    await nextTick();
    customInputRef.value?.focus();
    return;
  }

  submitting.value = true;
  validationError.value = '';
  try {
    const res = await apiRequest<{
      ok: true;
      targetSeriesId: string;
      targetSeriesName: string;
      mergedSeriesCount: number;
      movedBooksCount: number;
    }>('/api/series/merge', {
      method: 'POST',
      body: {
        sourceSeriesIds: props.seriesList.map((s) => s.id),
        targetSeriesId: !isCustomChoice.value ? selectedChoice.value : undefined,
        newSeriesName: isCustomChoice.value ? customTitle.value.trim() : undefined
      }
    });

    await libraryStore.syncNow();
    uiStore.pushToast(
      t('series.mergeSuccessToast', {
        mergedSeriesCount: res.mergedSeriesCount,
        targetName: res.targetSeriesName,
        movedBooksCount: res.movedBooksCount
      }),
      'success'
    );
    emit('merged', res.targetSeriesId);
    emit('close');
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <BaseModal
    :open="open"
    :title="t('series.mergeMultiModalTitle', { count: seriesList.length })"
    max-width="580px"
    @close="emit('close')"
  >
    <form
      id="series-merge-form"
      class="ds-stack"
      novalidate
      @submit.prevent="handleSubmit"
    >
      <fieldset class="merge-fieldset">
        <legend class="merge-legend">{{ t('series.mergeMultiLegend') }}</legend>

        <div class="merge-options-list">
          <div
            v-for="ser in orderedSeries"
            :key="ser.id"
            class="merge-choice-card"
            :class="{ 'is-selected': selectedChoice === ser.id }"
          >
            <input
              :id="`merge-choice-${ser.id}`"
              type="radio"
              name="merge-target-series"
              class="merge-choice-radio"
              :value="ser.id"
              :checked="selectedChoice === ser.id"
              :disabled="submitting"
              @change="handleChoiceChange(ser.id)"
            />
            <label :for="`merge-choice-${ser.id}`" class="merge-choice-label">
              <span class="merge-choice-thumb">
                <img
                  v-if="ser.coverUrl"
                  :src="ser.coverUrl"
                  :alt="ser.canonicalName"
                  width="38"
                  height="54"
                  loading="lazy"
                />
                <span v-else class="merge-choice-thumb-fallback" aria-hidden="true">
                  <BookOpen :size="16" />
                </span>
              </span>

              <span class="merge-choice-body">
                <strong class="merge-choice-title">{{ ser.canonicalName }}</strong>
                <span v-if="ser.primaryAuthors.length > 0" class="merge-choice-meta">
                  {{ ser.primaryAuthors.slice(0, 2).join(', ') }}
                </span>
                <span class="merge-choice-badges">
                  <span class="ds-badge ds-badge--accent">
                    {{ t('collection.ownedProgress', { owned: ser.ownedCount, total: ser.knownVolumesCount }) }}
                  </span>
                </span>
              </span>
            </label>
          </div>

          <!-- Option titre personnalisé -->
          <div
            class="merge-choice-card merge-choice-card--custom"
            :class="{ 'is-selected': isCustomChoice }"
          >
            <div class="merge-custom-row">
              <input
                id="merge-choice-custom"
                type="radio"
                name="merge-target-series"
                class="merge-choice-radio"
                :value="CUSTOM_CHOICE_VALUE"
                :checked="isCustomChoice"
                :disabled="submitting"
                @change="handleChoiceChange(CUSTOM_CHOICE_VALUE)"
              />
              <label for="merge-choice-custom" class="merge-choice-label merge-choice-label--simple">
                <strong class="merge-choice-title">{{ t('series.mergeCustomTitleOption') }}</strong>
              </label>
            </div>

            <div v-if="isCustomChoice" class="merge-custom-field">
              <label for="merge-custom-title-input" class="ds-label">
                {{ t('series.mergeCustomTitleLabel') }}
              </label>
              <input
                id="merge-custom-title-input"
                ref="customInputRef"
                v-model="customTitle"
                name="custom_series_title"
                type="text"
                class="ds-input merge-custom-input"
                maxlength="200"
                :placeholder="t('series.mergeCustomTitlePlaceholder')"
                :aria-invalid="Boolean(validationError)"
                :aria-describedby="validationError ? 'merge-custom-error' : undefined"
                :disabled="submitting"
                @input="validationError = ''"
              />
              <p
                v-if="validationError"
                id="merge-custom-error"
                class="merge-error-text"
                role="status"
                aria-live="polite"
              >
                {{ validationError }}
              </p>
            </div>
          </div>
        </div>
      </fieldset>

      <p class="ds-text-muted merge-note">{{ t('series.mergeLayer3Note') }}</p>
    </form>

    <template #footer>
      <button type="button" class="ds-btn" :disabled="submitting" @click="emit('close')">
        {{ t('app.cancel') }}
      </button>
      <button
        type="submit"
        form="series-merge-form"
        class="ds-btn ds-btn--primary"
        :disabled="submitting"
      >
        <GitMerge :size="16" aria-hidden="true" />
        <span>{{ submitting ? t('app.loading') : t('series.mergeConfirmBtn') }}</span>
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.merge-fieldset {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.merge-legend {
  padding: 0;
  margin-bottom: var(--space-1);
  font-size: 0.9rem;
  font-weight: 700;
  color: var(--text-primary);
}

.merge-options-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  max-height: 360px;
  overflow-y: auto;
  padding: 2px;
}

/* Bordure constante de 2px pour éviter tout décalage de mise en page à la sélection */
.merge-choice-card {
  --mc-bg: var(--bg-subtle);
  --mc-border: var(--border-strong);
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  border: 2px solid var(--mc-border);
  background: var(--mc-bg);
  transition: background-color 0.14s ease, border-color 0.14s ease;
}

.merge-choice-card--custom {
  flex-direction: column;
  align-items: stretch;
}

.merge-choice-card:has(.merge-choice-radio:checked) {
  --mc-bg: var(--accent-soft);
  --mc-border: var(--accent);
}

@supports not selector(:has(*)) {
  .merge-choice-card.is-selected {
    --mc-bg: var(--accent-soft);
    --mc-border: var(--accent);
  }
}

.merge-choice-card:has(.merge-choice-radio:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.merge-custom-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.merge-choice-radio {
  margin-top: 3px;
  accent-color: var(--accent);
  flex-shrink: 0;
  min-inline-size: 20px;
  min-block-size: 20px;
  cursor: pointer;
}

.merge-custom-row .merge-choice-radio {
  margin-top: 0;
}

.merge-choice-label {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  flex: 1;
  min-width: 0;
  cursor: pointer;
}

.merge-choice-label--simple {
  align-items: center;
  min-block-size: 32px;
}

.merge-choice-thumb {
  flex-shrink: 0;
  width: 38px;
  height: 54px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.merge-choice-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.merge-choice-thumb-fallback {
  color: var(--text-muted);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.merge-choice-body {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: 1;
  min-width: 0;
}

.merge-choice-title {
  font-size: 0.94rem;
  color: var(--text-primary);
  word-break: break-word;
}

.merge-choice-meta {
  font-size: 0.82rem;
  color: var(--text-secondary);
}

.merge-choice-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.merge-custom-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-inline-start: 28px;
}

.merge-custom-input {
  font: inherit;
  font-size: max(1rem, 1em);
}

.merge-error-text {
  margin: 0;
  font-size: 0.84rem;
  font-weight: 600;
  color: var(--danger);
}

.merge-note {
  margin: 0;
  font-size: 0.84rem;
  line-height: 1.4;
}
</style>
