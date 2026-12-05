<!-- src/client/components/books/BookCreatePanel.vue -->
<!-- Panneau réutilisable (DRY) de création d'un livre en 2 temps dans l'onglet « Créer un livre » de /scan :
     Étape 1 : recherche bibliographique anti-doublon (BookLookupPanel) avec raccourci « Créer directement sans rechercher » ;
     Étape 2 : formulaire complet (BookCreateForm) pré-rempli avec la saisie précédente (ou un ?isbn= / recherche texte). -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import BookCreateForm, { type BookCreateFormInitial } from './BookCreateForm.vue';
import BookLookupPanel, { type BookLookupHints } from './BookLookupPanel.vue';
import { apiRequest } from '../../api/client';
import { getErrorMessage } from '../../utils/error.util';
import { useLibraryStore } from '../../stores/library.store';
import { useUiStore } from '../../stores/ui.store';
import type { PhotoCandidateOption } from '../../stores/scan.store';
import type { BookView } from '../../../shared/types/domain.types';
import { t } from '../../../shared/locales';

const props = withDefaults(
  defineProps<{
    initialIsbn?: string;
    prefillHints?: BookLookupHints | null;
    initialStep?: 'search' | 'create';
    prefillVersion?: number;
  }>(),
  {
    initialIsbn: '',
    prefillHints: null,
    initialStep: 'search',
    prefillVersion: 0
  }
);

const emit = defineEmits<{
  (e: 'created', book: BookView): void;
}>();

const libraryStore = useLibraryStore();
const uiStore = useUiStore();

const step = ref<'search' | 'create'>(props.initialIsbn || props.initialStep === 'create' ? 'create' : 'search');
const draftHints = ref<BookLookupHints | null>(props.prefillHints ? { ...props.prefillHints } : null);
const selectingOption = ref(false);

watch(
  () => [props.initialIsbn, props.prefillVersion, props.initialStep] as const,
  ([isbn, , nextStep]) => {
    if (props.prefillHints) {
      draftHints.value = { ...props.prefillHints };
      step.value = nextStep;
    } else if (isbn) {
      draftHints.value = null;
      step.value = 'create';
    } else {
      draftHints.value = null;
      step.value = nextStep;
    }
  }
);

const initial = computed<BookCreateFormInitial>(() => {
  if (draftHints.value) {
    const h = draftHints.value;
    const authors = h.author
      ? h.author
          .split(/[,;]+/)
          .map((a) => a.trim())
          .filter(Boolean)
      : [];
    return {
      isbn13: h.isbn ?? '',
      title: h.title ?? '',
      seriesName: h.series ?? '',
      volumeNumber: h.volumeNumber ?? '',
      authors,
      publisher: h.publisher ?? null,
      oneShot: !h.series,
      expandSeries: Boolean(h.series),
      ownershipStatus: 'owned'
    };
  }
  return {
    isbn13: props.initialIsbn
  };
});

async function handleSelectFoundOption(option: PhotoCandidateOption): Promise<void> {
  selectingOption.value = true;
  try {
    const resolved = await apiRequest<{
      ok: true;
      results: Array<{ found: boolean; book: BookView | null }>;
    }>('/api/books/resolve-isbn', {
      method: 'POST',
      body: {
        isbns: [option.isbn13],
        channel: 'text_search',
        action: 'owned'
      },
      timeoutMs: 45000
    });
    const book = resolved.results[0]?.book ?? null;
    if (!book) {
      uiStore.pushToast(t('book.notFound'), 'warning');
      return;
    }
    await libraryStore.syncNow({ forceFullPull: true });
    uiStore.pushToast(t('series.addVolumeFoundToast', { title: book.title }), 'success');
    emit('created', book);
  } catch (err) {
    uiStore.pushToast(getErrorMessage(err), 'danger');
  } finally {
    selectingOption.value = false;
  }
}

function handleProceedToCreate(hints: BookLookupHints): void {
  draftHints.value = hints;
  step.value = 'create';
}

function handleBackToSearch(): void {
  step.value = 'search';
}

function handleCreated(book: BookView): void {
  emit('created', book);
}
</script>

<template>
  <div class="ds-stack">
    <div v-if="step === 'search'" class="ds-card">
      <BookLookupPanel
        mode="pick"
        allow-manual-create
        allow-direct-manual-create
        show-inline-actions
        :show-cancel-button="false"
        id-prefix="book-create-lookup"
        :busy="selectingOption"
        :initial-hints="draftHints ?? undefined"
        :description="t('book.createSearchDesc')"
        :select-label="t('book.addResultBtn')"
        @select-option="handleSelectFoundOption"
        @create-manual="handleProceedToCreate"
      />
    </div>

    <template v-else>
      <div class="ds-row ds-row--between book-create-panel__bar">
        <h2 class="book-create-panel__title">{{ t('book.createUnknownTitle') }}</h2>
        <button
          type="button"
          class="ds-btn ds-btn--ghost ds-btn--sm"
          @click="handleBackToSearch"
        >
          {{ t('book.createBackToSearchBtn') }}
        </button>
      </div>

      <BookCreateForm
        :initial="initial"
        @created="handleCreated"
        @cancel="handleBackToSearch"
      />
    </template>
  </div>
</template>

<style scoped>
.book-create-panel__bar {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.book-create-panel__title {
  margin: 0;
  font-size: 1.05rem;
}
</style>
