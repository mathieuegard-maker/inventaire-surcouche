<!-- src/client/components/books/BookLookupPanel.vue -->
<!-- Panneau réutilisable (DRY) de recherche bibliographique 6 champs + caméra ISBN + liste de propositions avec couvertures.
     Utilisé en modale (BookLookupModal) et en page pleine (BookCreateView étape 1). -->
<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { Camera } from '@lucide/vue';
import { apiRequest } from '../../api/client';
import { getErrorMessage } from '../../utils/error.util';
import { useUiStore } from '../../stores/ui.store';
import type { PhotoCandidateOption } from '../../stores/scan.store';
import { blurActiveTextInput, createResultsScrollController } from '../../utils/scroll-to-results';
import { t } from '../../../shared/locales';

const CameraBarcodeModal = defineAsyncComponent(() => import('../modals/CameraBarcodeModal.vue'));

export interface BookLookupHints {
  title?: string;
  series?: string;
  volumeNumber?: string;
  author?: string;
  publisher?: string;
  isbn?: string;
}

const props = withDefaults(
  defineProps<{
    mode: 'retry' | 'pick';
    description?: string;
    busy?: boolean;
    initialHints?: BookLookupHints;
    prefillHints?: BookLookupHints;
    prefillLabel?: string;
    allowManualCreate?: boolean;
    allowDirectManualCreate?: boolean;
    selectLabel?: string;
    formId?: string;
    idPrefix?: string;
    showInlineActions?: boolean;
    showCancelButton?: boolean;
  }>(),
  {
    description: undefined,
    busy: false,
    initialHints: undefined,
    prefillHints: undefined,
    prefillLabel: undefined,
    allowManualCreate: false,
    allowDirectManualCreate: false,
    selectLabel: undefined,
    formId: 'book-lookup-panel-form',
    idPrefix: 'lookup',
    showInlineActions: true,
    showCancelButton: false
  }
);

const emit = defineEmits<{
  (e: 'submit-hints', hints: BookLookupHints): void;
  (e: 'select-option', option: PhotoCandidateOption): void;
  (e: 'create-manual', hints: BookLookupHints): void;
  (e: 'cancel'): void;
  (e: 'update:searching', value: boolean): void;
}>();

const uiStore = useUiStore();

const manualTitle = ref('');
const manualSeries = ref('');
const manualVolume = ref('');
const manualAuthor = ref('');
const manualPublisher = ref('');
const manualIsbn = ref('');

const pickerCameraOpen = ref(false);
const searching = ref(false);
const hasSearched = ref(false);
const options = ref<PhotoCandidateOption[]>([]);
const lookupResultsRef = ref<HTMLElement | null>(null);
const lookupResultsStatusRef = ref<HTMLElement | null>(null);
const lookupResultsScroller = createResultsScrollController();
let searchSeq = 0;

const hasAnyInput = computed(() =>
  Boolean(
    manualTitle.value.trim() ||
      manualSeries.value.trim() ||
      manualVolume.value.trim() ||
      manualAuthor.value.trim() ||
      manualPublisher.value.trim() ||
      manualIsbn.value.trim()
  )
);

const hasPrefillData = computed(() => {
  const h = props.prefillHints;
  if (!h) return false;
  return Boolean(h.title || h.series || h.volumeNumber || h.author || h.publisher || h.isbn);
});

function clearAllFields(): void {
  manualTitle.value = '';
  manualSeries.value = '';
  manualVolume.value = '';
  manualAuthor.value = '';
  manualPublisher.value = '';
  manualIsbn.value = '';
}

function applyPrefillFromFile(): void {
  const h = props.prefillHints;
  if (!h) return;
  manualTitle.value = h.title ?? '';
  manualSeries.value = h.series ?? '';
  manualVolume.value = h.volumeNumber ?? '';
  manualAuthor.value = h.author ?? '';
  manualPublisher.value = h.publisher ?? '';
  manualIsbn.value = h.isbn ?? '';
}

function reset(hints?: BookLookupHints): void {
  manualTitle.value = hints?.title ?? '';
  manualSeries.value = hints?.series ?? '';
  manualVolume.value = hints?.volumeNumber ?? '';
  manualAuthor.value = hints?.author ?? '';
  manualPublisher.value = hints?.publisher ?? '';
  manualIsbn.value = hints?.isbn ?? '';
  options.value = [];
  hasSearched.value = false;
  pickerCameraOpen.value = false;
}

watch(
  () => props.initialHints,
  (next) => {
    reset(next);
  },
  { immediate: true }
);

watch(
  searching,
  (val) => {
    emit('update:searching', val);
  },
  { immediate: true }
);

onBeforeUnmount(() => {
  searchSeq++;
  lookupResultsScroller.cancelPending();
  if (searching.value) {
    searching.value = false;
  }
  emit('update:searching', false);
});

function buildHints(): BookLookupHints {
  return {
    title: manualTitle.value.trim() || undefined,
    series: manualSeries.value.trim() || undefined,
    volumeNumber: manualVolume.value.trim() || undefined,
    author: manualAuthor.value.trim() || undefined,
    publisher: manualPublisher.value.trim() || undefined,
    isbn: manualIsbn.value.trim() || undefined
  };
}

function handlePickerDetected(isbn13: string): void {
  manualIsbn.value = isbn13;
  pickerCameraOpen.value = false;
  void handleSubmit({ isbn: isbn13 });
}

async function handleSubmit(overrideHints?: BookLookupHints): Promise<void> {
  const hints = overrideHints ?? buildHints();
  blurActiveTextInput();
  if (props.mode === 'retry') {
    emit('submit-hints', hints);
    return;
  }

  const seq = ++searchSeq;
  searching.value = true;
  hasSearched.value = false;
  try {
    const res = await apiRequest<{ ok: true; options: PhotoCandidateOption[] }>('/api/books/lookup', {
      method: 'POST',
      body: hints,
      timeoutMs: 45000
    });
    if (seq !== searchSeq) return;
    options.value = res.options;
    hasSearched.value = true;
    await nextTick();
    if (seq === searchSeq) {
      await lookupResultsScroller.scrollToResults(lookupResultsRef.value, lookupResultsStatusRef.value);
    }
  } catch (err) {
    if (seq !== searchSeq) return;
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    if (seq === searchSeq) {
      searching.value = false;
    }
  }
}

defineExpose({ reset });
</script>

<template>
  <div class="ds-stack">
    <form :id="formId" class="ds-stack" @submit.prevent="handleSubmit()">
      <p class="ds-text-muted">{{ description || t('scan.photoManualHintDesc') }}</p>

      <div v-if="hasPrefillData || hasAnyInput" class="ds-row lookup-quick-bar">
        <button
          v-if="hasPrefillData"
          type="button"
          class="ds-btn ds-btn--soft ds-btn--sm"
          :disabled="searching || busy"
          @click="applyPrefillFromFile"
        >
          {{ prefillLabel || t('scan.lookupPrefillFromFileBtn') }}
        </button>
        <button
          v-if="hasAnyInput"
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          :disabled="searching || busy"
          @click="clearAllFields"
        >
          {{ t('scan.lookupClearAllBtn') }}
        </button>
      </div>

      <div class="lookup-field-row">
        <div class="ds-field lookup-field-grow">
          <label class="ds-label" :for="`${idPrefix}-isbn`">{{ t('scan.fieldIsbn') }}</label>
          <input :id="`${idPrefix}-isbn`" v-model="manualIsbn" type="text" class="ds-input" />
        </div>
        <button
          type="button"
          class="ds-btn ds-btn--soft ds-btn--sm lookup-clear-btn"
          :disabled="searching || busy"
          :aria-label="t('scan.cameraTitlePicker')"
          @click="pickerCameraOpen = true"
        >
          <Camera :size="18" aria-hidden="true" />
        </button>
        <button
          v-if="manualIsbn"
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm lookup-clear-btn"
          :aria-label="t('scan.clearField')"
          @click="manualIsbn = ''"
        >
          ✕
        </button>
      </div>

      <div class="lookup-field-row">
        <div class="ds-field lookup-field-grow">
          <label class="ds-label" :for="`${idPrefix}-title`">{{ t('scan.fieldTitle') }}</label>
          <input :id="`${idPrefix}-title`" v-model="manualTitle" type="text" class="ds-input" />
        </div>
        <button
          v-if="manualTitle"
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm lookup-clear-btn"
          :aria-label="t('scan.clearField')"
          @click="manualTitle = ''"
        >
          ✕
        </button>
      </div>

      <div class="ds-grid-2">
        <div class="lookup-field-row">
          <div class="ds-field lookup-field-grow">
            <label class="ds-label" :for="`${idPrefix}-series`">{{ t('scan.fieldSeries') }}</label>
            <input :id="`${idPrefix}-series`" v-model="manualSeries" type="text" class="ds-input" />
          </div>
          <button
            v-if="manualSeries"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm lookup-clear-btn"
            :aria-label="t('scan.clearField')"
            @click="manualSeries = ''"
          >
            ✕
          </button>
        </div>

        <div class="lookup-field-row">
          <div class="ds-field lookup-field-grow">
            <label class="ds-label" :for="`${idPrefix}-vol`">{{ t('scan.fieldVolume') }}</label>
            <input :id="`${idPrefix}-vol`" v-model="manualVolume" type="text" class="ds-input" />
          </div>
          <button
            v-if="manualVolume"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm lookup-clear-btn"
            :aria-label="t('scan.clearField')"
            @click="manualVolume = ''"
          >
            ✕
          </button>
        </div>
      </div>

      <div class="ds-grid-2">
        <div class="lookup-field-row">
          <div class="ds-field lookup-field-grow">
            <label class="ds-label" :for="`${idPrefix}-author`">{{ t('scan.fieldAuthor') }}</label>
            <input :id="`${idPrefix}-author`" v-model="manualAuthor" type="text" class="ds-input" />
          </div>
          <button
            v-if="manualAuthor"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm lookup-clear-btn"
            :aria-label="t('scan.clearField')"
            @click="manualAuthor = ''"
          >
            ✕
          </button>
        </div>

        <div class="lookup-field-row">
          <div class="ds-field lookup-field-grow">
            <label class="ds-label" :for="`${idPrefix}-pub`">{{ t('scan.fieldPublisher') }}</label>
            <input :id="`${idPrefix}-pub`" v-model="manualPublisher" type="text" class="ds-input" />
          </div>
          <button
            v-if="manualPublisher"
            type="button"
            class="ds-btn ds-btn--ghost ds-btn--sm lookup-clear-btn"
            :aria-label="t('scan.clearField')"
            @click="manualPublisher = ''"
          >
            ✕
          </button>
        </div>
      </div>

      <div v-if="showInlineActions" class="ds-row lookup-inline-actions">
        <button
          v-if="showCancelButton"
          type="button"
          class="ds-btn"
          :disabled="searching || busy"
          @click="emit('cancel')"
        >
          {{ t('app.cancel') }}
        </button>
        <button
          v-if="allowDirectManualCreate"
          type="button"
          class="ds-btn ds-btn--soft"
          :disabled="searching || busy"
          @click="emit('create-manual', buildHints())"
        >
          {{ t('book.createSkipSearchBtn') }}
        </button>
        <button type="submit" class="ds-btn ds-btn--primary" :disabled="searching || busy">
          {{ searching || busy ? t('app.loading') : t('scan.launchBnfSearch') }}
        </button>
      </div>
    </form>

    <!-- Liste des propositions trouvées avec couvertures (mode 'pick') -->
    <div v-if="mode === 'pick' && hasSearched" ref="lookupResultsRef" class="ds-stack lookup-results-section">
      <p
        ref="lookupResultsStatusRef"
        tabindex="-1"
        role="status"
        aria-live="polite"
        class="lookup-results-status"
      >
        {{
          options.length > 0
            ? t('scan.lookupResultsSummaryFound', { count: options.length })
            : t('scan.lookupResultsSummaryEmpty')
        }}
      </p>
      <div v-if="options.length === 0" class="ds-panel ds-stack lookup-not-found-box">
        <p v-if="allowManualCreate" class="lookup-not-found-msg">
          {{ t('scan.lookupNotFoundAskCreate') }}
        </p>
        <p v-else class="ds-text-muted lookup-empty-msg">{{ t('scan.photoRetryBnfNone') }}</p>

        <div v-if="allowManualCreate" class="ds-stack lookup-manual-box">
          <p class="ds-text-muted lookup-empty-msg">{{ t('scan.lookupCreateManualHint') }}</p>
          <div>
            <button
              type="button"
              class="ds-btn ds-btn--primary ds-btn--sm"
              :disabled="busy"
              @click="emit('create-manual', buildHints())"
            >
              {{ busy ? t('app.loading') : t('scan.lookupCreateManualBtn') }}
            </button>
          </div>
        </div>
      </div>
      <div v-else class="ds-stack">
        <strong class="ds-label">{{ t('scan.photoSelectOptionLabel') }}</strong>
        <div v-for="opt in options" :key="opt.isbn13" class="ds-panel lookup-option-row">
          <span class="lookup-option-cover">
            <img v-if="opt.coverUrl" :src="opt.coverUrl" :alt="opt.title" loading="lazy" />
            <span v-else class="lookup-option-cover__placeholder">
              {{ opt.title.slice(0, 2).toUpperCase() }}
            </span>
          </span>
          <div class="lookup-option-body">
            <strong>
              {{ opt.title }}
              <template v-if="opt.volumeNumber"> · T.{{ opt.volumeNumber }}</template>
            </strong>
            <span v-if="opt.seriesName" class="ds-text-muted">{{ opt.seriesName }}</span>
            <span v-if="(opt.editionCount ?? 1) > 1" class="ds-badge">
              {{ t('scan.photoEditionsGroupedBadge', { count: opt.editionCount! }) }}
            </span>
            <span class="ds-text-muted">
              {{ [opt.authors.join(', '), opt.publisher, opt.publishYear, opt.isbn13].filter(Boolean).join(' · ') }}
            </span>
          </div>
          <button
            type="button"
            class="ds-btn ds-btn--sm ds-btn--primary"
            :disabled="busy"
            @click="emit('select-option', opt)"
          >
            {{ busy ? t('app.loading') : selectLabel || t('book.replaceConfirmBtn') }}
          </button>
        </div>

        <div v-if="allowManualCreate" class="lookup-manual-fallback">
          <button
            type="button"
            class="ds-btn ds-btn--soft ds-btn--sm"
            :disabled="busy"
            @click="emit('create-manual', buildHints())"
          >
            {{ t('scan.lookupStillCreateManualBtn') }}
          </button>
        </div>
      </div>
    </div>

    <CameraBarcodeModal
      v-if="pickerCameraOpen"
      :open="pickerCameraOpen"
      mode="picker"
      @close="pickerCameraOpen = false"
      @detected="handlePickerDetected"
    />
  </div>
</template>

<style scoped>
.lookup-quick-bar {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.lookup-inline-actions {
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.lookup-empty-msg {
  margin: 0;
}

.lookup-not-found-msg {
  margin: 0;
  font-weight: 600;
  color: var(--text-primary);
}

.lookup-manual-box {
  padding-top: var(--space-2);
  border-top: 1px solid var(--border-subtle);
}

.lookup-manual-fallback {
  display: flex;
  justify-content: flex-end;
  padding-top: var(--space-1);
}

.lookup-field-row {
  display: flex;
  align-items: flex-end;
  gap: var(--space-2);
}

.lookup-field-grow {
  flex: 1;
}

.lookup-clear-btn {
  flex-shrink: 0;
  height: 40px;
}

.lookup-option-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}

.lookup-option-cover {
  width: 44px;
  height: 64px;
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}

.lookup-option-cover img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.lookup-option-cover__placeholder {
  font-size: 0.75rem;
  font-weight: 700;
  color: var(--text-muted);
}

.lookup-option-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  flex: 1;
  min-width: 0;
}

.lookup-results-section {
  scroll-margin-top: calc(var(--header-height) + env(safe-area-inset-top, 0px) + var(--space-3));
}

.lookup-results-status {
  margin: 0;
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--text-secondary);
}

.lookup-results-status:focus:not(:focus-visible) {
  outline: none;
}
</style>
