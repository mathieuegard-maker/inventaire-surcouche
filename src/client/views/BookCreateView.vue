<!-- src/client/views/BookCreateView.vue -->
<!-- Page dédiée de création d'un livre (/book/create) en 2 temps :
     Étape 1 : recherche bibliographique (BookLookupPanel) pour vérifier si l'ouvrage existe déjà ;
     Étape 2 : formulaire de création manuelle (BookCreateForm) pré-rempli avec la saisie précédente.
     Si un ?isbn=... est déjà passé en paramètre (retour d'un scan infructueux), ouvre directement l'étape 2. -->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import BookCreateForm, { type BookCreateFormInitial } from '../components/books/BookCreateForm.vue';
import BookLookupPanel, { type BookLookupHints } from '../components/books/BookLookupPanel.vue';
import { apiRequest, ApiClientError } from '../api/client';
import { useLibraryStore } from '../stores/library.store';
import { useUiStore } from '../stores/ui.store';
import type { PhotoCandidateOption } from '../stores/scan.store';
import type { BookView } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';

const route = useRoute();
const router = useRouter();
const libraryStore = useLibraryStore();
const uiStore = useUiStore();

const queryIsbn = computed(() => (typeof route.query.isbn === 'string' ? route.query.isbn.trim() : ''));
const step = ref<'search' | 'create'>(queryIsbn.value ? 'create' : 'search');
const draftHints = ref<BookLookupHints | null>(null);
const selectingOption = ref(false);

watch(queryIsbn, (isbn) => {
  if (isbn) {
    draftHints.value = null;
    step.value = 'create';
  }
});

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
    isbn13: queryIsbn.value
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
    await router.replace(`/book/${encodeURIComponent(book.id)}`);
  } catch (err) {
    uiStore.pushToast(err instanceof ApiClientError ? err.message : t('app.retry'), 'danger');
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

async function handleCreated(book: BookView): Promise<void> {
  await router.replace(`/book/${encodeURIComponent(book.id)}`);
}
</script>

<template>
  <section class="ds-stack">
    <div class="ds-row ds-row--between book-create-head">
      <h1>{{ t('book.createUnknownTitle') }}</h1>
      <button
        v-if="step === 'create' && !queryIsbn"
        type="button"
        class="ds-btn ds-btn--ghost ds-btn--sm"
        @click="handleBackToSearch"
      >
        {{ t('book.createBackToSearchBtn') }}
      </button>
    </div>

    <div v-if="step === 'search'" class="ds-card">
      <BookLookupPanel
        mode="pick"
        allow-manual-create
        allow-direct-manual-create
        show-inline-actions
        show-cancel-button
        id-prefix="book-create-lookup"
        :busy="selectingOption"
        :initial-hints="draftHints ?? undefined"
        :description="t('book.createSearchDesc')"
        :select-label="t('book.addResultBtn')"
        @cancel="router.back()"
        @select-option="handleSelectFoundOption"
        @create-manual="handleProceedToCreate"
      />
    </div>

    <BookCreateForm
      v-else
      :initial="initial"
      @created="handleCreated"
      @cancel="router.back()"
    />
  </section>
</template>

<style scoped>
.book-create-head {
  flex-wrap: wrap;
  gap: var(--space-2);
}

.book-create-head h1 {
  margin: 0;
}
</style>
