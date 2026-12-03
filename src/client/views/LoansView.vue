<!-- src/client/views/LoansView.vue -->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { ChevronDown, ChevronRight } from '@lucide/vue';
import BookCard from '../components/books/BookCard.vue';
import BatchActionBar from '../components/books/BatchActionBar.vue';
import ListControlBar from '../components/base/ListControlBar.vue';
import PaginationBar from '../components/base/PaginationBar.vue';
import ConfirmDeleteModal from '../components/modals/ConfirmDeleteModal.vue';
import BatchGenreModal, { type BatchGenresSubmitPayload } from '../components/modals/BatchGenreModal.vue';
import { useLibraryStore } from '../stores/library.store';
import { useAuthStore } from '../stores/auth.store';
import { useUiStore } from '../stores/ui.store';
import { filterEligibleBooksForBatchAction, type BatchActionType } from '../../shared/bibliographic/batch-actions.util';
import { applyBookListFilters, extractFilterFacets } from '../../shared/bibliographic/list-filter.util';
import { normalizeTextKey } from '../../shared/bibliographic/text-normalize.util';
import type { BookView } from '../../shared/types/domain.types';
import { t } from '../../shared/locales';

const router = useRouter();
const libraryStore = useLibraryStore();
const authStore = useAuthStore();
const uiStore = useUiStore();

const state = libraryStore.loansState;
const collapsedBorrowers = ref<Set<string>>(new Set());
const selectedIds = computed(() => new Set(state.selectedBookIds));
const deleteModalOpen = ref(false);
const genreModalOpen = ref(false);
const modalBusy = ref(false);

const facets = computed(() =>
  extractFilterFacets(libraryStore.lentBooks, authStore.profile?.defaultGenres ?? [])
);

const filteredLentBooks = computed(() => {
  const qNorm = normalizeTextKey(state.filters.query);
  // Permet aussi la recherche par nom d'emprunteur dans la recherche libre
  const baseByBorrowerOrFields = libraryStore.lentBooks.filter((b) => {
    if (!qNorm) return true;
    const borrowerNorm = normalizeTextKey(b.activeLoan?.borrowerName ?? '');
    if (borrowerNorm.includes(qNorm)) return true;
    return applyBookListFilters([b], state.filters).length > 0;
  });
  const list = applyBookListFilters(baseByBorrowerOrFields, { ...state.filters, query: '' });

  return [...list].sort((a, b) =>
    (b.activeLoan?.loanedAt ?? '').localeCompare(a.activeLoan?.loanedAt ?? '')
  );
});

const totalPages = computed(() => Math.max(1, Math.ceil(filteredLentBooks.value.length / state.pageSize)));

watch(
  [() => state.filters, () => state.mode],
  () => {
    state.page = 1;
  },
  { deep: true }
);

watch(
  () => state.pageSize,
  (nextSize, prevSize) => {
    if (!prevSize || nextSize === prevSize) return;
    const firstIndex = Math.max(0, (state.page - 1) * prevSize);
    state.page = Math.max(1, Math.floor(firstIndex / nextSize) + 1);
  }
);

watch(totalPages, (max) => {
  if (state.page > max) state.page = max;
});

const paginatedLentBooks = computed(() => {
  const start = (state.page - 1) * state.pageSize;
  return filteredLentBooks.value.slice(start, start + state.pageSize);
});

const borrowerGroups = computed(() => {
  const map = new Map<string, BookView[]>();
  for (const book of paginatedLentBooks.value) {
    const borrower = book.activeLoan?.borrowerName ?? '';
    if (!borrower) continue;
    const list = map.get(borrower) ?? [];
    list.push(book);
    map.set(borrower, list);
  }
  return Array.from(map.entries())
    .map(([borrower, books]) => ({ borrower, books }))
    .sort((a, b) => a.borrower.localeCompare(b.borrower, 'fr'));
});

const selectedBooks = computed(() =>
  filteredLentBooks.value.filter((b) => selectedIds.value.has(b.id))
);

function toggleBorrower(name: string): void {
  const next = new Set(collapsedBorrowers.value);
  if (next.has(name)) next.delete(name);
  else next.add(name);
  collapsedBorrowers.value = next;
}

function toggleSelect(bookId: string): void {
  const next = new Set(state.selectedBookIds);
  if (next.has(bookId)) next.delete(bookId);
  else next.add(bookId);
  state.selectedBookIds = Array.from(next);
}

function toggleSelectAllPage(): void {
  const pageIds = paginatedLentBooks.value.map((b) => b.id);
  const allSelected = pageIds.length > 0 && pageIds.every((id) => selectedIds.value.has(id));
  const next = new Set(state.selectedBookIds);
  if (allSelected) {
    for (const id of pageIds) next.delete(id);
  } else {
    for (const id of pageIds) next.add(id);
  }
  state.selectedBookIds = Array.from(next);
}

function clearSelection(): void {
  state.selectedBookIds = [];
}

function formatDate(iso?: string): string {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleDateString('fr-FR');
  } catch {
    return iso.slice(0, 10);
  }
}

async function handleReturnSingle(bookId: string): Promise<void> {
  const res = await libraryStore.returnBooks([bookId]);
  uiStore.pushToast(res.offlineQueued ? t('batch.offlineQueuedToast') : t('loans.returnedToast'), 'success');
}

async function handleBatchAction(action: BatchActionType): Promise<void> {
  const eligible = filterEligibleBooksForBatchAction(selectedBooks.value, action);
  if (eligible.length === 0) return;

  if (action === 'DELETE') {
    deleteModalOpen.value = true;
    return;
  }
  if (action === 'RETURN') {
    const res = await libraryStore.returnBooks(eligible.map((b) => b.id));
    uiStore.pushToast(res.offlineQueued ? t('batch.offlineQueuedToast') : t('loans.returnedToast'), 'success');
    clearSelection();
  }
}

async function confirmDelete(payload: {
  bookIds: string[];
  lentDecisions: Record<string, 'keep' | 'return_and_delete'>;
}): Promise<void> {
  modalBusy.value = true;
  try {
    const res = await libraryStore.applyBatchStatus({
      bookIds: payload.bookIds,
      status: 'none',
      lentDecisions: payload.lentDecisions
    });
    deleteModalOpen.value = false;
    clearSelection();
    uiStore.pushToast(res.offlineQueued ? t('batch.offlineQueuedToast') : t('batch.statusUpdatedToast'), 'success');
  } finally {
    modalBusy.value = false;
  }
}

async function confirmGenres(payload: BatchGenresSubmitPayload): Promise<void> {
  const ids = selectedBooks.value.map((b) => b.id);
  if (ids.length === 0) return;
  modalBusy.value = true;
  try {
    const res = await libraryStore.applyBatchGenres({ bookIds: ids, ...payload });
    genreModalOpen.value = false;
    clearSelection();
    uiStore.pushToast(t('batch.genresAppliedToast', { count: res.updatedCount }), 'success');
  } finally {
    modalBusy.value = false;
  }
}

function openBook(bookId: string): void {
  const orderedIds =
    state.mode === 'borrower'
      ? borrowerGroups.value.flatMap((g) => g.books.map((b) => b.id))
      : filteredLentBooks.value.map((b) => b.id);
  const fullIds = filteredLentBooks.value.map((b) => b.id);
  libraryStore.setNavigationList(fullIds.length > orderedIds.length ? fullIds : orderedIds);
  void router.push(`/book/${encodeURIComponent(bookId)}`);
}

onMounted(() => {
  if (state.scrollY > 0) window.scrollTo({ top: state.scrollY, behavior: 'auto' });
});

onBeforeUnmount(() => {
  state.scrollY = window.scrollY;
});
</script>

<template>
  <section class="ds-stack">
    <div class="ds-page-head">
      <h1>{{ t('loans.title') }}</h1>
      <span class="ds-badge ds-badge--accent">{{ t('collection.booksCount', { count: filteredLentBooks.length }) }}</span>
    </div>

    <div class="ds-segmented" role="tablist">
      <button
        type="button"
        role="tab"
        class="ds-segmented__btn"
        :class="{ 'ds-segmented__btn--active': state.mode === 'borrower' }"
        @click="state.mode = 'borrower'"
      >
        {{ t('loans.modeBorrower') }}
      </button>
      <button
        type="button"
        role="tab"
        class="ds-segmented__btn"
        :class="{ 'ds-segmented__btn--active': state.mode === 'chrono' }"
        @click="state.mode = 'chrono'"
      >
        {{ t('loans.modeChrono') }}
      </button>
    </div>

    <ListControlBar
      :filters="state.filters"
      :facets="facets"
      :enabled-facets="['mainCategory', 'genre', 'author', 'publisher', 'series', 'volumeNumber']"
      :placeholder="t('loans.searchPlaceholder')"
      :show-select-all="paginatedLentBooks.length > 0"
      @update:filters="(next) => (state.filters = next)"
      @select-all="toggleSelectAllPage"
    />

    <p v-if="filteredLentBooks.length === 0" class="ds-card ds-text-muted">
      {{ t('loans.empty') }}
    </p>

    <!-- Mode Par Emprunteur -->
    <div v-else-if="state.mode === 'borrower'" class="ds-stack">
      <div v-for="grp in borrowerGroups" :key="grp.borrower" class="ds-card ds-stack">
        <button
          type="button"
          class="loan-accordion-header"
          :aria-expanded="!collapsedBorrowers.has(grp.borrower)"
          @click="toggleBorrower(grp.borrower)"
        >
          <span class="loan-accordion-header__left">
            <ChevronRight v-if="collapsedBorrowers.has(grp.borrower)" :size="18" aria-hidden="true" />
            <ChevronDown v-else :size="18" aria-hidden="true" />
            <span class="loan-accordion-header__title">{{ grp.borrower }}</span>
          </span>
          <span class="ds-badge">
            {{ t('loans.borrowerBooksCount', { count: grp.books.length }) }}
          </span>
        </button>

        <div v-if="!collapsedBorrowers.has(grp.borrower)" class="ds-grid-2">
          <BookCard
            v-for="book in grp.books"
            :key="book.id"
            :book="book"
            selectable
            :selected="selectedIds.has(book.id)"
            :selection-mode="selectedIds.size > 0"
            @toggle-select="toggleSelect"
            @open="openBook"
          >
            <template #actions>
              <span v-if="book.activeLoan" class="ds-text-muted">
                {{ t('loans.lentSince', { date: formatDate(book.activeLoan.loanedAt) }) }}
              </span>
              <button type="button" class="ds-btn ds-btn--sm" @click="handleReturnSingle(book.id)">
                {{ t('loans.returnBook') }}
              </button>
            </template>
          </BookCard>
        </div>
      </div>
    </div>

    <!-- Mode Chronologique -->
    <div v-else class="ds-grid-2">
      <BookCard
        v-for="book in paginatedLentBooks"
        :key="book.id"
        :book="book"
        selectable
        :selected="selectedIds.has(book.id)"
        :selection-mode="selectedIds.size > 0"
        @toggle-select="toggleSelect"
        @open="openBook"
      >
        <template #actions>
          <span v-if="book.activeLoan" class="ds-text-muted">
            {{ t('loans.lentSince', { date: formatDate(book.activeLoan.loanedAt) }) }}
          </span>
          <button type="button" class="ds-btn ds-btn--sm" @click="handleReturnSingle(book.id)">
            {{ t('loans.returnBook') }}
          </button>
        </template>
      </BookCard>
    </div>

    <PaginationBar
      :page="state.page"
      :total-pages="totalPages"
      :page-size="state.pageSize"
      :total-items="filteredLentBooks.length"
      @update:page="(p) => (state.page = p)"
      @update:page-size="(s) => (state.pageSize = s)"
    />

    <BatchActionBar
      :selected-books="selectedBooks"
      @action="handleBatchAction"
      @open-genres="genreModalOpen = true"
      @clear="clearSelection"
    />

    <ConfirmDeleteModal
      :open="deleteModalOpen"
      :books="selectedBooks"
      :busy="modalBusy"
      @close="deleteModalOpen = false"
      @confirm="confirmDelete"
    />

    <BatchGenreModal
      :open="genreModalOpen"
      :book-count="selectedBooks.length"
      :default-genres="authStore.profile?.defaultGenres ?? []"
      :busy="modalBusy"
      @close="genreModalOpen = false"
      @confirm="confirmGenres"
      @add-default-genre="(g) => authStore.updateDefaultGenres('add', g)"
    />
  </section>
</template>

<style scoped>
.loan-accordion-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  width: 100%;
  border: none;
  background: transparent;
  padding: 0;
  cursor: pointer;
  color: var(--text-primary);
  text-align: left;
}

.loan-accordion-header__left {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

.loan-accordion-header__title {
  font-size: 1.02rem;
  font-weight: 700;
}
</style>
